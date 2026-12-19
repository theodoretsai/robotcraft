import * as THREE from "three";
import {
  BLOCKS,
  GRAVITY,
  PLAYER_EYE_HEIGHT,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  PLAYER_JUMP_SPEED,
  PLAYER_SPRINT_SPEED,
  PLAYER_WALK_SPEED,
} from "shared";
import type { PlayerAvatar } from "./PlayerAvatar.ts";
import type { BlockWorld } from "./WorldRenderer.ts";

/**
 * First/third-person player controller: owns the player's feet position,
 * velocity, yaw/pitch, the perspective camera and the fixed-step voxel AABB
 * physics. Pointer lock and raw DOM events are handled by GameView, which
 * forwards keys / mouse deltas here.
 *
 * Conventions: yaw 0 looks toward -Z (north). Look direction is
 * (-sin(yaw)cos(pitch), sin(pitch), -cos(yaw)cos(pitch)); camera Euler order
 * is "YXZ" with rotation.y = yaw, rotation.x = pitch.
 */

export interface PlayerPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

const FIXED_STEP = 1 / 60;
const MAX_FRAME_DT = 0.1;
const MAX_SUBSTEPS = 8;
const MAX_FALL_SPEED = 40;
const EPS = 1e-4;
const MOUSE_SENSITIVITY = 0.0022;
const PITCH_LIMIT = Math.PI / 2 - 0.01;
const THIRD_PERSON_DISTANCE = 4.5;
const THIRD_PERSON_MIN_DISTANCE = 1.2;
const THIRD_PERSON_TARGET_Y = 1.55;
const AVATAR_HIDE_DISTANCE = 0.7;
const VOID_RESPAWN_Y = -8;

export class PlayerController {
  readonly camera: THREE.PerspectiveCamera;
  readonly pos = new THREE.Vector3(64.5, 24, 64.5); // feet
  readonly vel = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  onGround = false;

  private readonly world: BlockWorld;
  private readonly avatar: PlayerAvatar;
  private readonly spawn = new THREE.Vector3(64.5, 24, 64.5);
  private readonly keys = new Set<string>();
  private readonly dir = new THREE.Vector3(0, 0, -1);
  private readonly eye = new THREE.Vector3();
  private locked = false;
  private thirdPerson = false;
  private accumulator = 0;
  private moving = false;
  private sprinting = false;

  constructor(world: BlockWorld, avatar: PlayerAvatar, aspect = 1) {
    this.world = world;
    this.avatar = avatar;
    this.camera = new THREE.PerspectiveCamera(75, aspect > 0 ? aspect : 1, 0.05, 400);
    this.camera.rotation.order = "YXZ";
    this.updateCamera();
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  getPos(): THREE.Vector3 {
    return this.pos;
  }

  /**
   * Ray origin for targeting: the player's eye (feet + 1.62). In first person
   * this equals the camera position; in third person it stays with the player
   * so building reach (5.0 from the eye) matches the server's validation.
   */
  getEye(): THREE.Vector3 {
    return this.eye;
  }

  /** Unit look direction (camera forward in both first and third person). */
  getDir(): THREE.Vector3 {
    return this.dir;
  }

  isLocked(): boolean {
    return this.locked;
  }

  isThirdPerson(): boolean {
    return this.thirdPerson;
  }

  isMoving(): boolean {
    return this.moving;
  }

  isSprinting(): boolean {
    return this.sprinting;
  }

  // -------------------------------------------------------------------------
  // Input (forwarded from GameView)
  // -------------------------------------------------------------------------

  setLocked(locked: boolean): void {
    this.locked = locked;
    if (!locked) this.clearKeys();
  }

  handleMouseMove(dx: number, dy: number): void {
    if (!this.locked) return;
    this.yaw -= dx * MOUSE_SENSITIVITY;
    this.pitch -= dy * MOUSE_SENSITIVITY;
    if (this.pitch > PITCH_LIMIT) this.pitch = PITCH_LIMIT;
    else if (this.pitch < -PITCH_LIMIT) this.pitch = -PITCH_LIMIT;
  }

  setKey(code: string, down: boolean): void {
    if (down) this.keys.add(code);
    else this.keys.delete(code);
  }

  clearKeys(): void {
    this.keys.clear();
    this.moving = false;
    this.sprinting = false;
  }

  toggleThirdPerson(): void {
    this.thirdPerson = !this.thirdPerson;
    this.updateCamera();
  }

  // -------------------------------------------------------------------------
  // Teleport / spawn
  // -------------------------------------------------------------------------

  setSpawn(x: number, y: number, z: number): void {
    this.spawn.set(x, y, z);
  }

  setPose(p: PlayerPose): void {
    this.pos.set(p.x, p.y, p.z);
    this.vel.set(0, 0, 0);
    this.yaw = p.yaw;
    this.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, p.pitch));
    this.onGround = false;
    this.accumulator = 0;
    this.moving = false;
    this.sprinting = false;
    this.updateCamera();
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  update(dt: number, inputEnabled: boolean): void {
    if (!inputEnabled) {
      this.moving = false;
      this.sprinting = false;
    }
    const clamped = Math.min(Math.max(dt, 0), MAX_FRAME_DT);
    this.accumulator += clamped;
    let steps = 0;
    while (this.accumulator >= FIXED_STEP && steps < MAX_SUBSTEPS) {
      this.stepPhysics(FIXED_STEP, inputEnabled);
      this.accumulator -= FIXED_STEP;
      steps++;
    }
    if (steps === MAX_SUBSTEPS) this.accumulator = 0;
    this.updateCamera();
  }

  private stepPhysics(h: number, inputEnabled: boolean): void {
    let fwd = 0;
    let strafe = 0;
    let jump = false;
    let sprint = false;
    if (inputEnabled) {
      const k = this.keys;
      if (k.has("KeyW")) fwd += 1;
      if (k.has("KeyS")) fwd -= 1;
      if (k.has("KeyD")) strafe += 1;
      if (k.has("KeyA")) strafe -= 1;
      jump = k.has("Space");
      sprint = k.has("ShiftLeft") || k.has("ShiftRight");
    }

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    // forward = (-sin, 0, -cos), right = (cos, 0, -sin)
    let wx = -sinY * fwd + cosY * strafe;
    let wz = -cosY * fwd - sinY * strafe;
    const len = Math.hypot(wx, wz);
    if (len > 0) {
      const speed = sprint ? PLAYER_SPRINT_SPEED : PLAYER_WALK_SPEED;
      wx = (wx / len) * speed;
      wz = (wz / len) * speed;
      this.moving = true;
      this.sprinting = sprint;
    } else {
      wx = 0;
      wz = 0;
      this.moving = false;
      this.sprinting = false;
    }
    this.vel.x = wx;
    this.vel.z = wz;

    if (jump && this.onGround) {
      this.vel.y = PLAYER_JUMP_SPEED;
      this.onGround = false;
    }

    // Gravity + terminal velocity
    this.vel.y -= GRAVITY * h;
    if (this.vel.y < -MAX_FALL_SPEED) this.vel.y = -MAX_FALL_SPEED;

    // Axis-separated movement: X, Z, then Y
    this.moveX(this.vel.x * h);
    this.moveZ(this.vel.z * h);
    this.onGround = false;
    this.moveY(this.vel.y * h);

    // Void respawn
    if (this.pos.y < VOID_RESPAWN_Y) {
      this.pos.copy(this.spawn);
      this.vel.set(0, 0, 0);
      this.onGround = false;
    }
  }

  private isSolid(x: number, y: number, z: number): boolean {
    const size = this.world.size;
    if (y < 0 || y >= size.y || x < 0 || x >= size.x || z < 0 || z >= size.z) return false;
    const id = this.world.getBlock(x, y, z);
    const def = BLOCKS[id];
    return def !== undefined && def.solid;
  }

  private moveX(dx: number): void {
    if (dx === 0) return;
    const hw = PLAYER_HALF_WIDTH;
    const nx = this.pos.x + dx;
    const minY = Math.floor(this.pos.y + EPS);
    const maxY = Math.floor(this.pos.y + PLAYER_HEIGHT - EPS);
    const minZ = Math.floor(this.pos.z - hw + EPS);
    const maxZ = Math.floor(this.pos.z + hw - EPS);
    const minX = Math.floor(nx - hw + EPS);
    const maxX = Math.floor(nx + hw - EPS);
    let hit = false;
    let edge = dx > 0 ? Infinity : -Infinity;
    for (let bx = minX; bx <= maxX; bx++) {
      for (let by = minY; by <= maxY; by++) {
        for (let bz = minZ; bz <= maxZ; bz++) {
          if (!this.isSolid(bx, by, bz)) continue;
          hit = true;
          if (dx > 0) {
            if (bx < edge) edge = bx;
          } else if (bx > edge) {
            edge = bx;
          }
        }
      }
    }
    if (hit) {
      this.pos.x = dx > 0 ? edge - hw : edge + 1 + hw;
      this.vel.x = 0;
    } else {
      this.pos.x = nx;
    }
  }

  private moveZ(dz: number): void {
    if (dz === 0) return;
    const hw = PLAYER_HALF_WIDTH;
    const nz = this.pos.z + dz;
    const minY = Math.floor(this.pos.y + EPS);
    const maxY = Math.floor(this.pos.y + PLAYER_HEIGHT - EPS);
    const minX = Math.floor(this.pos.x - hw + EPS);
    const maxX = Math.floor(this.pos.x + hw - EPS);
    const minZ = Math.floor(nz - hw + EPS);
    const maxZ = Math.floor(nz + hw - EPS);
    let hit = false;
    let edge = dz > 0 ? Infinity : -Infinity;
    for (let bz = minZ; bz <= maxZ; bz++) {
      for (let by = minY; by <= maxY; by++) {
        for (let bx = minX; bx <= maxX; bx++) {
          if (!this.isSolid(bx, by, bz)) continue;
          hit = true;
          if (dz > 0) {
            if (bz < edge) edge = bz;
          } else if (bz > edge) {
            edge = bz;
          }
        }
      }
    }
    if (hit) {
      this.pos.z = dz > 0 ? edge - hw : edge + 1 + hw;
      this.vel.z = 0;
    } else {
      this.pos.z = nz;
    }
  }

  private moveY(dy: number): void {
    if (dy === 0) return;
    const hw = PLAYER_HALF_WIDTH;
    const ny = this.pos.y + dy;
    const minX = Math.floor(this.pos.x - hw + EPS);
    const maxX = Math.floor(this.pos.x + hw - EPS);
    const minZ = Math.floor(this.pos.z - hw + EPS);
    const maxZ = Math.floor(this.pos.z + hw - EPS);
    const minY = Math.floor(ny + EPS);
    const maxY = Math.floor(ny + PLAYER_HEIGHT - EPS);
    let hit = false;
    let edge = dy > 0 ? Infinity : -Infinity;
    for (let by = minY; by <= maxY; by++) {
      for (let bx = minX; bx <= maxX; bx++) {
        for (let bz = minZ; bz <= maxZ; bz++) {
          if (!this.isSolid(bx, by, bz)) continue;
          hit = true;
          if (dy > 0) {
            if (by < edge) edge = by;
          } else if (by > edge) {
            edge = by;
          }
        }
      }
    }
    if (hit) {
      if (dy > 0) {
        // bumped head
        this.pos.y = edge - PLAYER_HEIGHT;
        this.vel.y = 0;
      } else {
        // landed
        this.pos.y = edge + 1;
        this.vel.y = 0;
        this.onGround = true;
      }
    } else {
      this.pos.y = ny;
    }
  }

  private updateCamera(): void {
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    this.dir.set(-sy * cp, sp, -cy * cp);

    this.camera.rotation.x = this.pitch;
    this.camera.rotation.y = this.yaw;
    this.camera.rotation.z = 0;
    this.eye.set(this.pos.x, this.pos.y + PLAYER_EYE_HEIGHT, this.pos.z);

    if (!this.thirdPerson) {
      this.camera.position.copy(this.eye);
      this.avatar.setVisible(false);
      return;
    }

    // Third person: orbit behind the player, pulled in by marching toward the
    // desired camera spot until a solid cell is hit (min distance 1.2).
    const tx = this.pos.x;
    const ty = this.pos.y + THIRD_PERSON_TARGET_Y;
    const tz = this.pos.z;
    let dist = THIRD_PERSON_DISTANCE;
    const stepLen = 0.1;
    const maxSteps = Math.ceil(THIRD_PERSON_DISTANCE / stepLen);
    for (let i = 1; i <= maxSteps; i++) {
      const d = i * stepLen;
      const px = tx - this.dir.x * d;
      const py = ty - this.dir.y * d;
      const pz = tz - this.dir.z * d;
      if (this.isSolid(Math.floor(px), Math.floor(py), Math.floor(pz))) {
        dist = Math.max(THIRD_PERSON_MIN_DISTANCE, d - stepLen);
        break;
      }
    }
    dist = Math.max(THIRD_PERSON_MIN_DISTANCE, Math.min(THIRD_PERSON_DISTANCE, dist));
    const cx = tx - this.dir.x * dist;
    const cyy = ty - this.dir.y * dist;
    const cz = tz - this.dir.z * dist;
    this.camera.position.set(cx, cyy, cz);

    this.avatar.setPose(this.pos.x, this.pos.y, this.pos.z, this.yaw);
    // Hide the avatar when the camera is within 0.7 of its body centre, or if
    // extreme upward pitch pulled the camera inside the player's own AABB.
    const adx = cx - this.pos.x;
    const ady = cyy - (this.pos.y + 1.0);
    const adz = cz - this.pos.z;
    const tooClose = adx * adx + ady * ady + adz * adz < AVATAR_HIDE_DISTANCE * AVATAR_HIDE_DISTANCE;
    const insideBody =
      Math.abs(adx) < 0.45 &&
      Math.abs(adz) < 0.45 &&
      cyy > this.pos.y - 0.05 &&
      cyy < this.pos.y + PLAYER_HEIGHT + 0.05;
    this.avatar.setVisible(!tooClose && !insideBody);
  }

  dispose(): void {
    this.keys.clear();
  }
}
