import * as THREE from "three";
import type { Facing } from "shared";

/**
 * 3D robot model + animation.
 *
 * - Group origin is the robot's feet at cell centre: (x + 0.5, y, z + 0.5).
 * - The model's front (eyes, visor, tool) faces -Z at rotation.y = 0, so
 *   facing yaws are: north 0, east -PI/2, south PI, west PI/2.
 * - Movement deltas are queued as cell steps and tweened at ~6 cells/s with a
 *   parabolic hop for step-ups and an accelerating fall for drops.
 * - Actions (mine / place / say / error) animate the arm / head / body and can
 *   run concurrently with walking.
 */

const FACING_YAW: Record<Facing, number> = {
  north: 0,
  east: -Math.PI / 2,
  south: Math.PI,
  west: Math.PI / 2,
};

const MOVE_SPEED = 6; // cells / second
const FALL_GRAVITY = 45;
const SNAP_QUEUE_LEN = 40;
const NAME_Y = 2.32;
const THINK_Y = 2.72;
const MAX_ACTION_QUEUE = 6;

type Cell = [number, number, number];
export type RobotActionKind = "mine" | "place" | "say" | "error";

export interface RobotInit {
  id: string;
  name: string;
  color: string;
}

interface StepAnim {
  fromX: number;
  fromY: number;
  fromZ: number;
  toX: number;
  toY: number;
  toZ: number;
  dx: number;
  dy: number;
  dz: number;
  dur: number;
  t: number;
  hop: number;
  falling: boolean;
  horizDur: number;
}

interface ActionReq {
  kind: RobotActionKind;
  dur: number;
  t: number;
  yaw: number | null;
}

// ---------------------------------------------------------------------------
// Canvas textures (name label + thinking dots)
// ---------------------------------------------------------------------------

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function makeLabelCanvas(name: string, color: string): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.clearRect(0, 0, 256, 64);
  ctx.fillStyle = "rgba(10, 13, 20, 0.78)";
  roundRectPath(ctx, 6, 8, 244, 48, 16);
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = color;
  roundRectPath(ctx, 6, 8, 244, 48, 16);
  ctx.stroke();

  // accent dot
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(32, 32, 7, 0, Math.PI * 2);
  ctx.fill();

  // name (shrinks to fit)
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = "#f5f8fc";
  const maxWidth = 186;
  let fontSize = 28;
  let label = name;
  for (; fontSize >= 14; fontSize -= 2) {
    ctx.font = `700 ${fontSize}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    if (ctx.measureText(label).width <= maxWidth) break;
  }
  if (ctx.measureText(label).width > maxWidth) {
    while (label.length > 1 && ctx.measureText(`${label}…`).width > maxWidth) label = label.slice(0, -1);
    label = `${label}…`;
  }
  ctx.fillText(label, 50, 33);
  return canvas;
}

function makeThinkingCanvas(color: string): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 48;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.clearRect(0, 0, 128, 48);
  ctx.fillStyle = "rgba(10, 13, 20, 0.78)";
  roundRectPath(ctx, 6, 6, 116, 36, 18);
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = color;
  roundRectPath(ctx, 6, 6, 116, 36, 18);
  ctx.stroke();

  ctx.fillStyle = "#ffe9a8";
  for (const cx of [40, 64, 88]) {
    ctx.beginPath();
    ctx.arc(cx, 24, 6.5, 0, Math.PI * 2);
    ctx.fill();
  }
  return canvas;
}

// ---------------------------------------------------------------------------
// RobotView
// ---------------------------------------------------------------------------

export class RobotView {
  readonly id: string;
  readonly group = new THREE.Group();

  private readonly model = new THREE.Group();
  private readonly armL = new THREE.Group();
  private readonly armR = new THREE.Group();
  private readonly head = new THREE.Group();
  private readonly ring: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private readonly label: THREE.Sprite;
  private readonly thinkingSprite: THREE.Sprite;
  private readonly labelTex: THREE.CanvasTexture;
  private readonly thinkingTex: THREE.CanvasTexture;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  // Movement state
  private readonly logical = { x: 0, y: 0, z: 0 };
  private readonly queue: Cell[] = [];
  private step: StepAnim | null = null;
  private baseYaw = 0;
  private yaw = 0;

  // Action state
  private action: ActionReq | null = null;
  private readonly actionQueue: ActionReq[] = [];

  // Misc
  private selected = false;
  private thinking = false;
  private time = Math.random() * 8;
  private walkPhase = 0;
  private walkBlend = 0;

  constructor(init: RobotInit) {
    this.id = init.id;
    this.group.name = `robot_${init.id}`;
    this.group.userData.robotId = init.id;
    this.group.add(this.model);

    const color = new THREE.Color(init.color);
    const colorLight = color.clone().lerp(new THREE.Color(0xffffff), 0.22);

    const bodyMat = this.mat({ color });
    const bodyLightMat = this.mat({ color: colorLight });
    const darkMat = this.mat({ color: 0x2c313a });
    const wheelMat = this.mat({ color: 0x1b1e24 });
    const metalMat = this.mat({ color: 0x9aa2ad });
    const eyeMat = this.mat({ color: 0xffe27a, emissive: 0xffcf3a, emissiveIntensity: 2 });
    const antennaMat = this.mat({ color, emissive: color, emissiveIntensity: 1.6 });

    // --- Chassis (y 0.25..0.70) + wheels ---
    this.mesh(new THREE.BoxGeometry(0.7, 0.45, 0.6), bodyMat, 0, 0.475, 0, this.model);
    this.mesh(new THREE.BoxGeometry(0.56, 0.16, 0.46), darkMat, 0, 0.2, 0, this.model);
    this.mesh(new THREE.BoxGeometry(0.72, 0.1, 0.1), darkMat, 0, 0.33, -0.3, this.model); // front bumper
    this.mesh(new THREE.BoxGeometry(0.36, 0.16, 0.04), darkMat, 0, 0.55, -0.31, this.model); // grille

    const wheelGeo = new THREE.CylinderGeometry(0.16, 0.16, 0.12, 12);
    const hubGeo = new THREE.CylinderGeometry(0.06, 0.06, 0.14, 10);
    const wheelSpots: Array<[number, number]> = [
      [0.37, -0.18],
      [0.37, 0.18],
      [-0.37, -0.18],
      [-0.37, 0.18],
    ];
    for (const [wx, wz] of wheelSpots) {
      const wheel = this.mesh(wheelGeo.clone(), wheelMat, wx, 0.16, wz, this.model);
      wheel.rotation.z = Math.PI / 2;
      const hub = this.mesh(hubGeo.clone(), metalMat, wx, 0.16, wz, this.model);
      hub.rotation.z = Math.PI / 2;
    }

    // --- Torso (y 0.70..1.20) ---
    this.mesh(new THREE.BoxGeometry(0.6, 0.5, 0.45), bodyLightMat, 0, 0.95, 0, this.model);
    this.mesh(new THREE.BoxGeometry(0.34, 0.2, 0.05), darkMat, 0, 0.93, -0.23, this.model); // chest panel
    this.mesh(new THREE.BoxGeometry(0.14, 0.06, 0.04), eyeMat, 0, 1.08, -0.26, this.model); // chest light

    // --- Head group (pivot at y 1.375 so the error-shake rotates naturally) ---
    this.head.position.set(0, 1.375, 0);
    this.model.add(this.head);
    this.mesh(new THREE.BoxGeometry(0.45, 0.35, 0.4), bodyLightMat, 0, 0, 0, this.head);
    this.mesh(new THREE.BoxGeometry(0.38, 0.17, 0.05), darkMat, 0, 0.015, -0.2, this.head); // visor
    this.mesh(new THREE.BoxGeometry(0.085, 0.085, 0.04), eyeMat, 0.1, 0.015, -0.235, this.head);
    this.mesh(new THREE.BoxGeometry(0.085, 0.085, 0.04), eyeMat, -0.1, 0.015, -0.235, this.head);
    this.mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.3, 6), darkMat, 0.14, 0.325, 0.06, this.head);
    this.mesh(new THREE.SphereGeometry(0.055, 10, 8), antennaMat, 0.14, 0.5, 0.06, this.head);

    // --- Arms (pivot at shoulders, y 1.12) ---
    this.armL.position.set(-0.39, 1.12, 0);
    this.armR.position.set(0.39, 1.12, 0);
    this.model.add(this.armL, this.armR);
    const shoulderGeo = new THREE.SphereGeometry(0.1, 10, 8);
    const armGeo = new THREE.BoxGeometry(0.16, 0.55, 0.16);
    for (const arm of [this.armL, this.armR]) {
      this.mesh(shoulderGeo.clone(), darkMat, 0, 0, 0, arm);
      this.mesh(armGeo.clone(), bodyMat, 0, -0.275, 0, arm);
    }
    // small block "tool" held at the end of the right arm
    this.mesh(new THREE.BoxGeometry(0.2, 0.18, 0.2), metalMat, 0, -0.64, -0.04, this.armR);
    this.mesh(new THREE.BoxGeometry(0.21, 0.05, 0.21), darkMat, 0, -0.64, -0.04, this.armR);

    // --- Selection ring ---
    const ringGeo = new THREE.RingGeometry(0.45, 0.58, 32);
    this.geometries.push(ringGeo);
    const ringMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.materials.push(ringMat);
    this.ring = new THREE.Mesh(ringGeo, ringMat);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.03;
    this.ring.visible = false;
    this.ring.renderOrder = 3;
    this.ring.raycast = () => {};
    this.group.add(this.ring);

    // --- Name label sprite ---
    this.labelTex = new THREE.CanvasTexture(makeLabelCanvas(init.name, init.color));
    this.labelTex.colorSpace = THREE.SRGBColorSpace;
    this.labelTex.minFilter = THREE.LinearFilter;
    this.labelTex.magFilter = THREE.LinearFilter;
    this.labelTex.generateMipmaps = false;
    const labelMat = new THREE.SpriteMaterial({ map: this.labelTex, transparent: true, depthWrite: false });
    this.materials.push(labelMat);
    this.label = new THREE.Sprite(labelMat);
    this.label.position.set(0, NAME_Y, 0);
    this.label.scale.set(1.6, 0.4, 1);
    this.label.renderOrder = 10;
    this.group.add(this.label);

    // --- Thinking dots sprite ---
    this.thinkingTex = new THREE.CanvasTexture(makeThinkingCanvas(init.color));
    this.thinkingTex.colorSpace = THREE.SRGBColorSpace;
    this.thinkingTex.minFilter = THREE.LinearFilter;
    this.thinkingTex.magFilter = THREE.LinearFilter;
    this.thinkingTex.generateMipmaps = false;
    const thinkMat = new THREE.SpriteMaterial({ map: this.thinkingTex, transparent: true, depthWrite: false });
    this.materials.push(thinkMat);
    this.thinkingSprite = new THREE.Sprite(thinkMat);
    this.thinkingSprite.position.set(0, THINK_Y, 0);
    this.thinkingSprite.scale.set(0.8, 0.3, 1);
    this.thinkingSprite.renderOrder = 11;
    this.thinkingSprite.visible = false;
    this.group.add(this.thinkingSprite);
  }

  private mat(params: THREE.MeshLambertMaterialParameters): THREE.MeshLambertMaterial {
    const m = new THREE.MeshLambertMaterial(params);
    this.materials.push(m);
    return m;
  }

  private mesh(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    parent: THREE.Object3D,
  ): THREE.Mesh {
    this.geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    parent.add(mesh);
    return mesh;
  }

  // -------------------------------------------------------------------------
  // Public controls
  // -------------------------------------------------------------------------

  setSelected(selected: boolean): void {
    this.selected = selected;
    this.ring.visible = selected;
    if (!selected) {
      this.ring.scale.set(1, 1, 1);
      this.ring.material.opacity = 0.9;
    }
  }

  setThinking(thinking: boolean): void {
    if (this.thinking === thinking) return;
    this.thinking = thinking;
    this.thinkingSprite.visible = thinking;
  }

  /** Instantly places the robot at a cell (snapshot load / initial spawn). */
  teleport(x: number, y: number, z: number, facing: Facing): void {
    this.queue.length = 0;
    this.step = null;
    this.logical.x = x;
    this.logical.y = y;
    this.logical.z = z;
    this.group.position.set(x + 0.5, y, z + 0.5);
    this.baseYaw = FACING_YAW[facing] ?? 0;
    this.yaw = this.baseYaw;
    this.group.rotation.y = this.yaw;
    this.action = null;
    this.actionQueue.length = 0;
    this.walkBlend = 0;
    this.model.position.set(0, 0, 0);
    this.model.rotation.set(0, 0, 0);
    this.armL.rotation.set(0, 0, 0);
    this.armR.rotation.set(0, 0, 0);
    this.head.rotation.set(0, 0, 0);
  }

  /**
   * Queues cell steps for a robot movement delta. `path` lists the cells
   * walked (start exclusive, end inclusive); when omitted the caller passes
   * the destination cell alone and the robot tweens if adjacent, else snaps.
   */
  enqueueMove(path: Array<[number, number, number]>, facing: Facing): void {
    this.baseYaw = FACING_YAW[facing] ?? this.baseYaw;
    for (const c of path) this.queue.push([c[0], c[1], c[2]]);
    if (this.queue.length > SNAP_QUEUE_LEN) {
      // Too far behind the server: snap to the latest destination.
      const last = this.queue[this.queue.length - 1];
      this.queue.length = 0;
      this.step = null;
      this.logical.x = last[0];
      this.logical.y = last[1];
      this.logical.z = last[2];
      this.group.position.set(last[0] + 0.5, last[1], last[2] + 0.5);
      this.walkBlend = 0;
    }
  }

  /** Queues an action animation (runs concurrently with movement). */
  playAction(action: RobotActionKind, target?: { x: number; y: number; z: number }): void {
    let yaw: number | null = null;
    if ((action === "mine" || action === "place") && target) {
      const dx = target.x + 0.5 - this.group.position.x;
      const dz = target.z + 0.5 - this.group.position.z;
      if (dx * dx + dz * dz > 1e-4) yaw = Math.atan2(-dx, -dz);
    }
    const dur = action === "mine" ? 0.66 : action === "place" ? 0.52 : action === "say" ? 0.72 : 0.5;
    if (this.actionQueue.length >= MAX_ACTION_QUEUE) this.actionQueue.shift();
    this.actionQueue.push({ kind: action, dur, t: 0, yaw });
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  update(dt: number): void {
    const d = Math.min(Math.max(dt, 0), 0.1);
    this.time += d;

    // --- Movement ---
    let remaining = d;
    let guard = 0;
    while (remaining > 1e-6 && guard++ < 8) {
      if (!this.step) {
        if (this.queue.length === 0) break;
        this.beginNextStep();
        if (!this.step) break;
      }
      const st = this.step;
      if (!st) break;
      const left = (1 - st.t) * st.dur;
      const use = Math.min(remaining, left);
      st.t += use / st.dur;
      remaining -= use;
      if (st.t >= 1 - 1e-9) {
        this.group.position.set(st.toX, st.toY, st.toZ);
        this.step = null;
      } else {
        this.applyStep(st);
      }
    }

    const isMoving = this.step !== null || this.queue.length > 0;
    const targetBlend = isMoving ? 1 : 0;
    this.walkBlend += (targetBlend - this.walkBlend) * Math.min(1, d * 12);
    if (isMoving) this.walkPhase += d * 11;

    // --- Actions ---
    if (this.action) {
      this.action.t += d;
      if (this.action.t >= this.action.dur) this.action = null;
    }
    if (!this.action && this.actionQueue.length > 0) {
      const nextAction = this.actionQueue.shift();
      if (nextAction) {
        nextAction.t = 0;
        this.action = nextAction;
      }
    }
    const act = this.action;
    const actKind = act ? act.kind : null;
    const au = act ? Math.min(1, act.t / act.dur) : 0;

    // --- Facing ---
    const targetYaw = act && act.yaw !== null ? act.yaw : this.baseYaw;
    let dyaw = targetYaw - this.yaw;
    dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
    this.yaw += dyaw * Math.min(1, d * 11);
    this.group.rotation.y = this.yaw;

    // --- Pose ---
    const swing = Math.sin(this.walkPhase) * 0.6 * this.walkBlend;
    let modelY = 0;
    let modelZ = 0;
    let modelRotX = -0.05 * this.walkBlend;
    let modelRotZ = Math.sin(this.walkPhase) * 0.045 * this.walkBlend;
    if (isMoving) {
      modelY += Math.abs(Math.sin(this.walkPhase)) * 0.045 * this.walkBlend;
    } else {
      modelY += Math.sin(this.time * 2.0) * 0.018; // idle hover bob
    }

    let armLx = swing;
    let armRx = -swing;
    let armLz = 0;
    let armRz = 0;
    let headX = 0;
    let headY = 0;
    let headZ = 0;

    if (actKind === "mine") {
      const ph = au * 3 * Math.PI * 2;
      const chop = -Math.cos(ph); // -1 down/forward … +1 raised
      armRx = 1.3 + 0.85 * chop; // 0.45 (down-forward) … 2.15 (raised)
      armLx = 0.3 + 0.2 * chop;
      modelRotX = -0.12 - 0.06 * chop;
      modelY -= 0.02 * Math.max(0, -chop);
    } else if (actKind === "place") {
      const reach = Math.sin(Math.PI * Math.min(1, au / 0.85));
      armRx = 1.55 * reach;
      armLx = -0.25 * reach;
      modelRotX = -0.1 * reach;
      modelZ = -0.06 * reach;
      const pop = Math.sin(Math.PI * Math.min(1, Math.max(0, (au - 0.35) / 0.35)));
      if (pop > 0) modelY += 0.07 * pop;
    } else if (actKind === "say") {
      const up = Math.sin(Math.PI * Math.min(1, au / 0.92));
      armRz = 2.25 * up;
      armLz = -2.25 * up;
      armRx = 0;
      armLx = 0;
      modelY += Math.abs(Math.sin(au * Math.PI * 2)) * 0.15 * Math.sin(Math.PI * au);
      headZ = 0.08 * up;
    } else if (actKind === "error") {
      headY = Math.sin(au * Math.PI * 6) * 0.42 * (1 - au);
      armRx = -0.15 * Math.sin(Math.PI * au);
      armLx = -0.15 * Math.sin(Math.PI * au);
      modelY -= 0.02 * Math.sin(Math.PI * au);
    }

    this.model.position.set(0, modelY, modelZ);
    this.model.rotation.set(modelRotX, 0, modelRotZ);
    this.armL.rotation.set(armLx, 0, armLz);
    this.armR.rotation.set(armRx, 0, armRz);
    this.head.rotation.set(headX, headY, headZ);

    // --- Indicators ---
    if (this.thinking) {
      this.thinkingSprite.position.y = THINK_Y + Math.abs(Math.sin(this.time * 4.5)) * 0.12;
    }
    if (this.selected) {
      const p = 1 + 0.07 * Math.sin(this.time * 5);
      this.ring.scale.set(p, p, 1);
      this.ring.material.opacity = 0.72 + 0.24 * Math.sin(this.time * 5);
    }
  }

  private beginNextStep(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      const ax = this.logical.x;
      const ay = this.logical.y;
      const az = this.logical.z;
      const bx = next[0];
      const by = next[1];
      const bz = next[2];
      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      if (dx === 0 && dy === 0 && dz === 0) continue;

      // Non-adjacent (or teleport-ish) jumps snap directly to the target.
      if (Math.abs(dx) > 1 || Math.abs(dz) > 1 || dy > 2) {
        this.logical.x = bx;
        this.logical.y = by;
        this.logical.z = bz;
        this.group.position.set(bx + 0.5, by, bz + 0.5);
        this.step = null;
        this.walkBlend = 0;
        continue;
      }

      const dh = Math.hypot(dx, dz);
      const flatDur = dh > 0 ? dh / MOVE_SPEED : 0;
      let dur: number;
      let hop = 0;
      let falling = false;
      if (dy > 0) {
        // step up: parabolic hop
        dur = Math.max(flatDur, 0.18 + 0.04 * dy);
        hop = 0.3 + 0.14 * Math.min(dy, 1);
      } else if (dy < 0) {
        // drop: accelerate straight down (+ horizontal travel finished early)
        falling = true;
        const fallTime = Math.sqrt((2 * -dy) / FALL_GRAVITY);
        dur = Math.max(flatDur, fallTime);
      } else {
        dur = Math.max(flatDur, 0.14);
      }

      this.step = {
        fromX: ax + 0.5,
        fromY: ay,
        fromZ: az + 0.5,
        toX: bx + 0.5,
        toY: by,
        toZ: bz + 0.5,
        dx,
        dy,
        dz,
        dur,
        t: 0,
        hop,
        falling,
        horizDur: flatDur,
      };
      this.logical.x = bx;
      this.logical.y = by;
      this.logical.z = bz;
      return;
    }
    this.step = null;
  }

  private applyStep(st: StepAnim): void {
    const t = Math.min(1, st.t);
    const pos = this.group.position;
    if (st.falling) {
      const th = st.horizDur > 0 ? Math.min(1, (t * st.dur) / st.horizDur) : 1;
      pos.x = st.fromX + (st.toX - st.fromX) * th;
      pos.z = st.fromZ + (st.toZ - st.fromZ) * th;
      pos.y = st.fromY + st.dy * (t * t);
    } else {
      pos.x = st.fromX + (st.toX - st.fromX) * t;
      pos.z = st.fromZ + (st.toZ - st.fromZ) * t;
      pos.y = st.fromY + st.dy * t + st.hop * Math.sin(Math.PI * t);
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.labelTex.dispose();
    this.thinkingTex.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }
}
