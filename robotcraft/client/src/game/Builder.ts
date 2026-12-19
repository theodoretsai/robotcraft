import * as THREE from "three";
import {
  AIR,
  BLOCKS,
  BLOCK_BY_NAME,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  PLAYER_PLACE_MARGIN,
  PLAYER_REACH,
  breakDuration,
  tierRequirementText,
} from "shared";
import { getSelectedBlock, useStore } from "../state/store.ts";
import { sendBuildBreak, sendBuildPlace } from "../state/net.ts";
import type { BlockWorld } from "./WorldRenderer.ts";
import type { PlayerController } from "./PlayerController.ts";
import { GHOST_BAD_COLOR, GHOST_OK_COLOR, makeCrackOverlay, makeGhostBox } from "./effects.ts";

/**
 * Player building: voxel DDA targeting, block highlight, ghost preview,
 * hold-to-break progress with a darkening crack overlay, and the build_*
 * network requests. Nothing is applied locally — the server delta mutates the
 * world (WorldRenderer.setBlock) and updates the inventory.
 */

export interface VoxelHit {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  dist: number;
  id: number;
}

interface Cell {
  x: number;
  y: number;
  z: number;
}

interface Candidate {
  cell: Cell;
  inBounds: boolean;
  legal: boolean;
  blockName: string | null;
}

interface BreakCooldown {
  x: number;
  y: number;
  z: number;
  until: number;
}

const BREAK_COOLDOWN = 0.25;
const BREAK_HINT_INTERVAL = 1.5;
const PLACE_DEBOUNCE = 0.12;

/**
 * Amanatides–Woo voxel traversal. Returns the first non-air cell hit within
 * maxDist, along with the normal of the face the ray entered through.
 * Leaving the world bounds ends the ray (miss).
 */
export function raycastVoxel(
  world: BlockWorld,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
): VoxelHit | null {
  const size = world.size;
  const inBounds = (ix: number, iy: number, iz: number): boolean =>
    ix >= 0 && iy >= 0 && iz >= 0 && ix < size.x && iy < size.y && iz < size.z;

  let x = Math.floor(ox);
  let y = Math.floor(oy);
  let z = Math.floor(oz);
  if (inBounds(x, y, z)) {
    const id0 = world.getBlock(x, y, z);
    if (id0 !== AIR) return { x, y, z, nx: 0, ny: 0, nz: 0, dist: 0, id: id0 };
  }

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
  let tMaxX = stepX > 0 ? (x + 1 - ox) / dx : stepX < 0 ? (x - ox) / dx : Infinity;
  let tMaxY = stepY > 0 ? (y + 1 - oy) / dy : stepY < 0 ? (y - oy) / dy : Infinity;
  let tMaxZ = stepZ > 0 ? (z + 1 - oz) / dz : stepZ < 0 ? (z - oz) / dz : Infinity;

  let nx = 0;
  let ny = 0;
  let nz = 0;
  let t = 0;
  for (let iter = 0; iter < 512; iter++) {
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      t = tMaxX;
      x += stepX;
      tMaxX += tDeltaX;
      nx = -stepX;
      ny = 0;
      nz = 0;
    } else if (tMaxY <= tMaxZ) {
      t = tMaxY;
      y += stepY;
      tMaxY += tDeltaY;
      nx = 0;
      ny = -stepY;
      nz = 0;
    } else {
      t = tMaxZ;
      z += stepZ;
      tMaxZ += tDeltaZ;
      nx = 0;
      ny = 0;
      nz = -stepZ;
    }
    if (t > maxDist) return null;
    if (!inBounds(x, y, z)) return null;
    const id = world.getBlock(x, y, z);
    if (id !== AIR) return { x, y, z, nx, ny, nz, dist: t, id };
  }
  return null;
}

export class Builder {
  private readonly scene: THREE.Scene;
  private readonly world: BlockWorld;
  private readonly player: PlayerController;
  private readonly highlight: THREE.Group;
  private readonly highlightGeos: THREE.BufferGeometry[] = [];
  private readonly highlightMats: THREE.Material[] = [];
  private readonly ghost: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
  private readonly crack: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
  /** Optional hook run right before a build_* request (GameView flushes player_state). */
  private readonly beforeBuild: (() => void) | null;

  private inputEnabled = false;
  private breakHeld = false;
  private hit: VoxelHit | null = null;
  private breakCell: Cell | null = null;
  private breakProgress = 0;
  private breakCooldown: BreakCooldown | null = null;
  private lastBreakHintAt = -Infinity;
  private lastPlaceAt = -Infinity;
  private time = 0;

  constructor(scene: THREE.Scene, world: BlockWorld, player: PlayerController, beforeBuild?: () => void) {
    this.scene = scene;
    this.world = world;
    this.player = player;
    this.beforeBuild = beforeBuild ?? null;

    // Target block highlight: black wireframe with a faint white inner line
    // so it stays readable on dark blocks too.
    this.highlight = new THREE.Group();
    const outerGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.004, 1.004, 1.004));
    const outerMat = new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.9 });
    const outer = new THREE.LineSegments(outerGeo, outerMat);
    const innerGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(0.994, 0.994, 0.994));
    const innerMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.3 });
    const inner = new THREE.LineSegments(innerGeo, innerMat);
    outer.renderOrder = 6;
    inner.renderOrder = 6;
    this.highlight.add(outer, inner);
    this.highlight.visible = false;
    this.highlightGeos.push(outerGeo, innerGeo);
    this.highlightMats.push(outerMat, innerMat);
    scene.add(this.highlight);

    this.ghost = makeGhostBox();
    scene.add(this.ghost);
    this.crack = makeCrackOverlay();
    scene.add(this.crack);
  }

  // -------------------------------------------------------------------------
  // External control (from GameView)
  // -------------------------------------------------------------------------

  setBreakHeld(held: boolean): void {
    if (held === this.breakHeld) return;
    this.breakHeld = held;
    if (!held) this.resetBreak();
  }

  /** Clears all transient state (used on snapshot load). */
  reset(): void {
    this.hit = null;
    this.breakHeld = false;
    this.resetBreak();
    this.breakCooldown = null;
    this.lastBreakHintAt = -Infinity;
    this.lastPlaceAt = -Infinity;
    this.highlight.visible = false;
    this.ghost.visible = false;
  }

  /** Attempts a placement at the current target (RMB). */
  place(): void {
    if (!this.player.isLocked()) return;
    if (useStore.getState().promptOpen) return;
    if (this.time - this.lastPlaceAt < PLACE_DEBOUNCE) return;
    const evalResult = this.evaluate();
    const cand = evalResult.cand;
    if (!cand || !cand.legal || !cand.blockName) return;
    this.lastPlaceAt = this.time;
    this.beforeBuild?.();
    sendBuildPlace(cand.cell.x, cand.cell.y, cand.cell.z, cand.blockName);
  }

  // -------------------------------------------------------------------------
  // Per-frame update
  // -------------------------------------------------------------------------

  update(dt: number, inputEnabled: boolean): void {
    const d = Math.min(Math.max(dt, 0), 0.1);
    this.time += d;
    this.inputEnabled = inputEnabled;

    if (this.breakCooldown && this.time >= this.breakCooldown.until) this.breakCooldown = null;

    if (!inputEnabled) {
      this.hit = null;
      this.breakHeld = false;
      this.breakCell = null;
      this.breakProgress = 0;
      this.highlight.visible = false;
      this.ghost.visible = false;
      this.crack.visible = false;
      return;
    }

    const { hit, cand } = this.evaluate();
    this.hit = hit;

    // --- Highlight ---
    if (hit) {
      this.highlight.visible = true;
      this.highlight.position.set(hit.x + 0.5, hit.y + 0.5, hit.z + 0.5);
    } else {
      this.highlight.visible = false;
    }

    // --- Ghost preview ---
    if (cand && cand.inBounds && cand.blockName) {
      this.ghost.visible = true;
      this.ghost.position.set(cand.cell.x + 0.5, cand.cell.y + 0.5, cand.cell.z + 0.5);
      if (cand.legal) {
        this.ghost.material.color.setHex(GHOST_OK_COLOR);
        this.ghost.material.opacity = 0.45;
      } else {
        this.ghost.material.color.setHex(GHOST_BAD_COLOR);
        this.ghost.material.opacity = 0.35;
      }
      this.ghost.scale.setScalar(1 + Math.sin(this.time * 4) * 0.012);
    } else {
      this.ghost.visible = false;
    }

    // --- Breaking (hold LMB) ---
    this.updateBreaking(d, hit);
  }

  private evaluate(): { hit: VoxelHit | null; cand: Candidate | null } {
    const eye = this.player.getEye();
    const dir = this.player.getDir();
    const hit = raycastVoxel(this.world, eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, PLAYER_REACH);
    if (!hit) return { hit: null, cand: null };

    const store = useStore.getState();
    const cx = hit.x + hit.nx;
    const cy = hit.y + hit.ny;
    const cz = hit.z + hit.nz;
    const size = this.world.size;
    const inBounds = cx >= 0 && cy >= 0 && cz >= 0 && cx < size.x && cy < size.y && cz < size.z;
    const blockName = getSelectedBlock(store);
    let legal = false;

    if (inBounds && blockName) {
      const def = BLOCK_BY_NAME[blockName];
      const count = store.playerInventory[blockName] ?? 0;
      if (def && def.placeable && count > 0) {
        legal =
          this.world.getBlock(cx, cy, cz) === AIR &&
          this.hasSolidNeighbor(cx, cy, cz) &&
          !this.intersectsPlayer(cx, cy, cz) &&
          !this.occupiedByRobot(store.robots, cx, cy, cz);
      }
    }

    return { hit, cand: { cell: { x: cx, y: cy, z: cz }, inBounds, legal, blockName } };
  }

  private isNonAir(x: number, y: number, z: number): boolean {
    const s = this.world.size;
    if (x < 0 || y < 0 || z < 0 || x >= s.x || y >= s.y || z >= s.z) return false;
    return this.world.getBlock(x, y, z) !== AIR;
  }

  private hasSolidNeighbor(x: number, y: number, z: number): boolean {
    return (
      this.isNonAir(x + 1, y, z) ||
      this.isNonAir(x - 1, y, z) ||
      this.isNonAir(x, y + 1, z) ||
      this.isNonAir(x, y - 1, z) ||
      this.isNonAir(x, y, z + 1) ||
      this.isNonAir(x, y, z - 1)
    );
  }

  private intersectsPlayer(x: number, y: number, z: number): boolean {
    const p = this.player.getPos();
    // Same allowance the server applies in cellIntersectsPlayerAabb, so the
    // ghost never shows green for a placement the server will reject.
    const hw = PLAYER_HALF_WIDTH + PLAYER_PLACE_MARGIN;
    return (
      p.x + hw > x &&
      p.x - hw < x + 1 &&
      p.y + PLAYER_HEIGHT > y &&
      p.y < y + 1 &&
      p.z + hw > z &&
      p.z - hw < z + 1
    );
  }

  private occupiedByRobot(robots: Record<string, { x: number; y: number; z: number }>, x: number, y: number, z: number): boolean {
    for (const r of Object.values(robots)) {
      if (r.x === x && r.z === z && (r.y === y || r.y + 1 === y)) return true;
    }
    return false;
  }

  private resetBreak(): void {
    this.breakCell = null;
    this.breakProgress = 0;
    this.crack.visible = false;
  }

  private updateBreaking(dt: number, hit: VoxelHit | null): void {
    if (!this.breakHeld || !hit) {
      this.breakCell = null;
      this.breakProgress = 0;
      this.crack.visible = false;
      return;
    }

    const { x, y, z } = hit;
    if (!this.breakCell || this.breakCell.x !== x || this.breakCell.y !== y || this.breakCell.z !== z) {
      // Target changed → reset progress on the new block.
      this.breakCell = { x, y, z };
      this.breakProgress = 0;
    }

    const cd = this.breakCooldown;
    const inCooldown = cd !== null && cd.x === x && cd.y === y && cd.z === z && this.time < cd.until;
    if (inCooldown) {
      this.breakProgress = 0;
    } else {
      const blockId = this.world.getBlock(x, y, z);
      const def = BLOCKS[blockId];
      if (!def || blockId === AIR) {
        this.breakProgress = 0;
      } else {
        const store = useStore.getState();
        const dur = breakDuration(def, store.playerInventory);
        if (dur === null) {
          this.breakProgress = 0;
          if (this.time - this.lastBreakHintAt >= BREAK_HINT_INTERVAL) {
            this.lastBreakHintAt = this.time;
            const reason = !Number.isFinite(def.minTier)
              ? `${def.name} is unbreakable`
              : `${def.name} ${tierRequirementText(def)}`;
            useStore.setState({ lastReject: { reason, action: "break", ts: Date.now() } });
          }
        } else {
          this.breakProgress += dt / Math.max(dur, 0.05);
          if (this.breakProgress >= 1) {
            this.beforeBuild?.();
            sendBuildBreak(x, y, z);
            this.breakProgress = 0;
            this.breakCooldown = { x, y, z, until: this.time + BREAK_COOLDOWN };
          }
        }
      }
    }

    // Crack overlay: darkens the block as progress builds, with a tiny pulse.
    if (this.breakProgress > 0.001) {
      const p = Math.min(1, this.breakProgress);
      this.crack.visible = true;
      this.crack.position.set(
        x + 0.5 + Math.sin(this.time * 53) * 0.008,
        y + 0.5 + Math.cos(this.time * 47) * 0.008,
        z + 0.5 + Math.sin(this.time * 41) * 0.008,
      );
      this.crack.scale.setScalar(1 + 0.012 * Math.sin(this.time * 46));
      this.crack.material.opacity = 0.15 + 0.5 * p;
    } else {
      this.crack.visible = false;
    }
  }

  dispose(): void {
    this.scene.remove(this.highlight);
    this.scene.remove(this.ghost);
    this.scene.remove(this.crack);
    for (const g of this.highlightGeos) g.dispose();
    for (const m of this.highlightMats) m.dispose();
    this.ghost.geometry.dispose();
    this.ghost.material.dispose();
    this.crack.geometry.dispose();
    this.crack.material.dispose();
  }
}
