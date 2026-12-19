import * as THREE from "three";
import { CHUNK_SIZE } from "shared";
import { buildChunkGeometry } from "./ChunkMesher.ts";
import { createAtlas, type Atlas } from "./textures.ts";

/**
 * Owns the voxel world's visual representation: sky, lights, the shared atlas
 * material and one mesh per 16x16x16 chunk. Also the single source of truth
 * for block reads/writes after a snapshot has been loaded.
 */

export interface BlockWorld {
  readonly size: { x: number; y: number; z: number };
  getBlock(x: number, y: number, z: number): number;
}

export interface WorldSize {
  x: number;
  y: number;
  z: number;
}

// Sky / atmosphere palette
const SKY_TOP = "#3f88db";
const SKY_MID = "#7fbcef";
const SKY_LOW = "#c3e2f8";
const SKY_HORIZON = "#e9f5ff";
const FOG_COLOR = 0xe6f2fd;
const FOG_NEAR = 60;
const FOG_FAR = 190;

// Lights
const HEMI_SKY = 0xc4e3ff;
const HEMI_GROUND = 0x8f8a7c;
const HEMI_INTENSITY = 1.02;
const SUN_COLOR = 0xfff1d6;
const SUN_INTENSITY = 2.2;
/** Sun offset relative to the shadow focus point (constant direction; from the north-west so west fronts are lit). */
const SUN_OFFSET = new THREE.Vector3(-55, 95, -45);
const SHADOW_EXTENT = 48;
const SHADOW_MAP_SIZE = 2048;

function makeSkyTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, SKY_TOP);
  g.addColorStop(0.42, SKY_MID);
  g.addColorStop(0.74, SKY_LOW);
  g.addColorStop(1, SKY_HORIZON);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 4, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export class WorldRenderer implements BlockWorld {
  readonly group = new THREE.Group();
  readonly atlas: Atlas;
  readonly material: THREE.MeshLambertMaterial;
  /** Chunk meshes keyed `${cx},${cy},${cz}`. */
  readonly chunks = new Map<string, THREE.Mesh>();

  blocks: Uint8Array = new Uint8Array(0);
  size: WorldSize = { x: 0, y: 0, z: 0 };

  private readonly scene: THREE.Scene;
  private readonly hemi: THREE.HemisphereLight;
  private readonly sun: THREE.DirectionalLight;
  private readonly skyTexture: THREE.CanvasTexture;
  private chunkCountX = 0;
  private chunkCountY = 0;
  private chunkCountZ = 0;

  constructor(scene: THREE.Scene) {
    this.scene = scene;

    this.group.name = "voxel-world";
    scene.add(this.group);

    // Sky + fog
    this.skyTexture = makeSkyTexture();
    scene.background = this.skyTexture;
    scene.fog = new THREE.Fog(FOG_COLOR, FOG_NEAR, FOG_FAR);

    // Lights
    this.hemi = new THREE.HemisphereLight(HEMI_SKY, HEMI_GROUND, HEMI_INTENSITY);
    this.hemi.position.set(0, 100, 0);
    scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(SUN_COLOR, SUN_INTENSITY);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    const cam = this.sun.shadow.camera;
    cam.left = -SHADOW_EXTENT;
    cam.right = SHADOW_EXTENT;
    cam.top = SHADOW_EXTENT;
    cam.bottom = -SHADOW_EXTENT;
    cam.near = 1;
    cam.far = 260;
    cam.updateProjectionMatrix();
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.05;
    scene.add(this.sun);
    scene.add(this.sun.target);
    this.setShadowFocus(64, 20, 64);

    // Atlas material shared by every chunk mesh
    this.atlas = createAtlas();
    this.material = new THREE.MeshLambertMaterial({ map: this.atlas.texture });
  }

  /**
   * Replaces the whole world with a fresh snapshot's blocks. Disposes all old
   * chunk geometries and builds every chunk mesh synchronously.
   */
  loadWorld(blocks: Uint8Array, size: WorldSize): void {
    for (const mesh of this.chunks.values()) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
    }
    this.chunks.clear();

    this.blocks = blocks;
    this.size = { x: size.x, y: size.y, z: size.z };
    const cs = CHUNK_SIZE;
    this.chunkCountX = Math.ceil(size.x / cs);
    this.chunkCountY = Math.ceil(size.y / cs);
    this.chunkCountZ = Math.ceil(size.z / cs);

    for (let cy = 0; cy < this.chunkCountY; cy++) {
      for (let cz = 0; cz < this.chunkCountZ; cz++) {
        for (let cx = 0; cx < this.chunkCountX; cx++) {
          this.rebuildChunk(cx, cy, cz);
        }
      }
    }
  }

  getBlock(x: number, y: number, z: number): number {
    if (x < 0 || y < 0 || z < 0 || x >= this.size.x || y >= this.size.y || z >= this.size.z) return 0;
    return this.blocks[x + this.size.x * (z + this.size.z * y)];
  }

  /**
   * Mutates the block array and synchronously rebuilds the containing chunk
   * plus any face-adjacent chunk (when the cell sits on a chunk border).
   * Returns true if the block actually changed.
   */
  setBlock(x: number, y: number, z: number, id: number): boolean {
    if (x < 0 || y < 0 || z < 0 || x >= this.size.x || y >= this.size.y || z >= this.size.z) return false;
    const idx = x + this.size.x * (z + this.size.z * y);
    if (this.blocks[idx] === id) return false;
    this.blocks[idx] = id;

    const cs = CHUNK_SIZE;
    const cx = Math.floor(x / cs);
    const cy = Math.floor(y / cs);
    const cz = Math.floor(z / cs);
    const lx = x - cx * cs;
    const ly = y - cy * cs;
    const lz = z - cz * cs;

    this.rebuildChunk(cx, cy, cz);
    if (lx === 0) this.rebuildChunk(cx - 1, cy, cz);
    else if (lx === cs - 1) this.rebuildChunk(cx + 1, cy, cz);
    if (ly === 0) this.rebuildChunk(cx, cy - 1, cz);
    else if (ly === cs - 1) this.rebuildChunk(cx, cy + 1, cz);
    if (lz === 0) this.rebuildChunk(cx, cy, cz - 1);
    else if (lz === cs - 1) this.rebuildChunk(cx, cy, cz + 1);
    return true;
  }

  rebuildChunk(cx: number, cy: number, cz: number): void {
    if (cx < 0 || cy < 0 || cz < 0 || cx >= this.chunkCountX || cy >= this.chunkCountY || cz >= this.chunkCountZ) {
      return;
    }
    const key = `${cx},${cy},${cz}`;
    const existing = this.chunks.get(key);
    const geometry = buildChunkGeometry(this.blocks, this.size, cx, cy, cz, this.atlas.uvFor);
    const pos = geometry.getAttribute("position");
    if (!pos || pos.count === 0) {
      if (existing) {
        this.group.remove(existing);
        existing.geometry.dispose();
        this.chunks.delete(key);
      }
      geometry.dispose();
      return;
    }

    if (existing) {
      existing.geometry.dispose();
      existing.geometry = geometry;
      return;
    }

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = `chunk_${key}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    this.chunks.set(key, mesh);
    this.group.add(mesh);
  }

  /**
   * Keeps the sun's shadow frustum (ortho +/-48) centred on the player by
   * moving the directional light + target together (constant sun direction).
   */
  setShadowFocus(x: number, y: number, z: number): void {
    const fx = Math.round(x);
    const fy = Math.round(y);
    const fz = Math.round(z);
    this.sun.target.position.set(fx, fy, fz);
    this.sun.position.set(fx + SUN_OFFSET.x, fy + SUN_OFFSET.y, fz + SUN_OFFSET.z);
    this.sun.target.updateMatrixWorld();
  }

  dispose(): void {
    for (const mesh of this.chunks.values()) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
    }
    this.chunks.clear();
    this.material.dispose();
    this.atlas.texture.dispose();

    this.scene.remove(this.group);
    this.scene.remove(this.hemi);
    this.scene.remove(this.sun);
    this.scene.remove(this.sun.target);
    this.sun.shadow.dispose();
    this.hemi.dispose();

    if (this.scene.background === this.skyTexture) this.scene.background = null;
    if (this.scene.fog) this.scene.fog = null;
    this.skyTexture.dispose();
  }
}
