import * as THREE from "three";

/**
 * Lightweight CPU particle bursts + shared visual helpers for the builder
 * (ghost preview box, crack overlay).
 */

const MAX_PARTICLES = 240;
const PARTICLE_GRAVITY = 22;

export const GHOST_OK_COLOR = 0x66ff88;
export const GHOST_BAD_COLOR = 0xff5555;

interface Particle {
  mesh: THREE.Mesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>;
  vel: THREE.Vector3;
  life: number;
  maxLife: number;
  size: number;
  spinX: number;
  spinY: number;
  spinZ: number;
}

export type SolidTest = (x: number, y: number, z: number) => boolean;

export class Effects {
  private readonly scene: THREE.Scene;
  private readonly geometry: THREE.BoxGeometry;
  private readonly isSolid: SolidTest | null;
  private readonly pool: Particle[] = [];
  private readonly active: Particle[] = [];
  private readonly free: Particle[] = [];
  private readonly tmpColor = new THREE.Color();

  constructor(scene: THREE.Scene, isSolid?: SolidTest) {
    this.scene = scene;
    this.geometry = new THREE.BoxGeometry(1, 1, 1);
    this.isSolid = isSolid ?? null;
  }

  private obtain(): Particle | null {
    const reused = this.free.pop();
    if (reused) return reused;
    if (this.pool.length >= MAX_PARTICLES) return null;
    const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const mesh = new THREE.Mesh(this.geometry, material);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = false;
    mesh.matrixAutoUpdate = true;
    this.scene.add(mesh);
    const p: Particle = {
      mesh,
      vel: new THREE.Vector3(),
      life: 0,
      maxLife: 0.6,
      size: 0.1,
      spinX: 0,
      spinY: 0,
      spinZ: 0,
    };
    this.pool.push(p);
    return p;
  }

  /**
   * Spawns a small burst of block-colored fragments centred on cell (x,y,z).
   */
  spawnBurst(x: number, y: number, z: number, colorHex: string, count = 14): void {
    const cx = x + 0.5;
    const cy = y + 0.5;
    const cz = z + 0.5;
    this.tmpColor.set(colorHex);
    for (let i = 0; i < count; i++) {
      const p = this.obtain();
      if (!p) break;
      p.maxLife = 0.45 + Math.random() * 0.35;
      p.life = p.maxLife;
      p.size = 0.08 + Math.random() * 0.06;
      p.mesh.visible = true;
      p.mesh.position.set(
        cx + (Math.random() - 0.5) * 0.7,
        cy + (Math.random() - 0.5) * 0.7,
        cz + (Math.random() - 0.5) * 0.7,
      );
      p.mesh.rotation.set(Math.random() * Math.PI * 2, Math.random() * Math.PI * 2, Math.random() * Math.PI * 2);
      p.mesh.scale.setScalar(p.size);
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.2 + Math.random() * 2.2;
      p.vel.set(Math.cos(ang) * spd, 1.6 + Math.random() * 3.0, Math.sin(ang) * spd);
      p.spinX = (Math.random() - 0.5) * 12;
      p.spinY = (Math.random() - 0.5) * 12;
      p.spinZ = (Math.random() - 0.5) * 12;
      p.mesh.material.color
        .copy(this.tmpColor)
        .offsetHSL(0, (Math.random() - 0.5) * 0.08, (Math.random() - 0.5) * 0.14);
      this.active.push(p);
    }
  }

  update(dt: number): void {
    if (this.active.length === 0) return;
    const d = Math.min(dt, 0.1);
    for (let i = this.active.length - 1; i >= 0; i--) {
      const p = this.active[i];
      p.life -= d;
      if (p.life <= 0) {
        p.mesh.visible = false;
        this.active.splice(i, 1);
        this.free.push(p);
        continue;
      }
      p.vel.y -= PARTICLE_GRAVITY * d;
      const pos = p.mesh.position;
      const nx = pos.x + p.vel.x * d;
      const ny = pos.y + p.vel.y * d;
      const nz = pos.z + p.vel.z * d;
      if (
        this.isSolid &&
        p.vel.y < 0 &&
        this.isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz))
      ) {
        // land on the block top: bounce weakly and scrub horizontal speed
        p.vel.y *= -0.3;
        p.vel.x *= 0.55;
        p.vel.z *= 0.55;
      } else {
        pos.set(nx, ny, nz);
      }
      p.mesh.rotation.x += p.spinX * d;
      p.mesh.rotation.y += p.spinY * d;
      p.mesh.rotation.z += p.spinZ * d;
      const k = p.life / p.maxLife;
      p.mesh.scale.setScalar(p.size * (0.3 + 0.7 * Math.min(1, k * 2.5)));
    }
  }

  /** Instantly hides all live particles (used on snapshot reload). */
  clear(): void {
    for (const p of this.active) {
      p.mesh.visible = false;
      this.free.push(p);
    }
    this.active.length = 0;
  }

  dispose(): void {
    this.clear();
    for (const p of this.pool) {
      this.scene.remove(p.mesh);
      p.mesh.material.dispose();
    }
    this.pool.length = 0;
    this.free.length = 0;
    this.geometry.dispose();
  }
}

/** Translucent 0.98-size cube tinted green/red for the placement preview. */
export function makeGhostBox(): THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial> {
  const geometry = new THREE.BoxGeometry(0.98, 0.98, 0.98);
  const material = new THREE.MeshBasicMaterial({
    color: GHOST_OK_COLOR,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.visible = false;
  mesh.renderOrder = 5;
  return mesh;
}

/** Translucent black 1.004 cube used as the mining crack/darken overlay. */
export function makeCrackOverlay(): THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial> {
  const geometry = new THREE.BoxGeometry(1.004, 1.004, 1.004);
  const material = new THREE.MeshBasicMaterial({
    color: 0x000000,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.visible = false;
  mesh.renderOrder = 4;
  return mesh;
}
