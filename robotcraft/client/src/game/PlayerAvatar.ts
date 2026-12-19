import * as THREE from "three";
import { PLAYER_COLOR } from "shared";

/**
 * The player's visible body, shown in third person (V).
 * Built from boxes, ~1.8 tall with feet at the group origin, front facing -Z
 * (so rotation.y = yaw matches the camera convention).
 */

const SKIN = "#e9b98d";
const PANTS = "#3f5278";
const SHOES = "#33363f";
const HAIR = "#4d3322";
const EYES = "#22252c";

export class PlayerAvatar {
  readonly group = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly legL = new THREE.Group();
  private readonly legR = new THREE.Group();
  private readonly armL = new THREE.Group();
  private readonly armR = new THREE.Group();
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private phase = 0;
  private blend = 0;

  constructor() {
    this.group.name = "player-avatar";
    this.group.add(this.body);

    const skin = this.mat(SKIN);
    const shirt = this.mat(PLAYER_COLOR);
    const sleeve = new THREE.MeshLambertMaterial({ color: new THREE.Color(PLAYER_COLOR).multiplyScalar(0.86) });
    this.materials.push(sleeve);
    const pants = this.mat(PANTS);
    const shoes = this.mat(SHOES);
    const hair = this.mat(HAIR);
    const eyes = this.mat(EYES);

    // --- Legs (pivot at hip, y = 0.75) ---
    this.legL.position.set(0.14, 0.75, 0);
    this.legR.position.set(-0.14, 0.75, 0);
    this.body.add(this.legL, this.legR);
    for (const leg of [this.legL, this.legR]) {
      this.box(0.22, 0.75, 0.24, pants, 0, -0.375, 0, leg);
      this.box(0.24, 0.13, 0.32, shoes, 0, -0.685, -0.035, leg);
    }

    // --- Torso + belt ---
    this.box(0.56, 0.65, 0.3, shirt, 0, 1.075, 0, this.body);
    this.box(0.575, 0.07, 0.315, pants, 0, 0.79, 0, this.body);
    // simple chest pocket for a bit of detail
    this.box(0.16, 0.12, 0.02, sleeve, 0.14, 1.16, -0.152, this.body);

    // --- Arms (pivot at shoulder, y = 1.38) ---
    this.armL.position.set(0.36, 1.38, 0);
    this.armR.position.set(-0.36, 1.38, 0);
    this.body.add(this.armL, this.armR);
    for (const arm of [this.armL, this.armR]) {
      this.box(0.17, 0.5, 0.22, sleeve, 0, -0.23, 0, arm);
      this.box(0.15, 0.16, 0.2, skin, 0, -0.56, 0, arm);
    }
    this.armL.rotation.z = 0.05;
    this.armR.rotation.z = -0.05;

    // --- Head (pivot at neck, y = 1.40; head centre at +0.21 → 1.61) ---
    const head = new THREE.Group();
    head.position.set(0, 1.4, 0);
    this.body.add(head);
    this.box(0.42, 0.42, 0.42, skin, 0, 0.21, 0, head);
    this.box(0.44, 0.11, 0.44, hair, 0, 0.395, 0.005, head); // hair cap
    this.box(0.44, 0.28, 0.07, hair, 0, 0.23, 0.195, head); // back of hair
    this.box(0.075, 0.085, 0.03, eyes, 0.1, 0.22, -0.21, head);
    this.box(0.075, 0.085, 0.03, eyes, -0.1, 0.22, -0.21, head);
    this.box(0.09, 0.035, 0.03, hair, 0.1, 0.3, -0.21, head); // brows
    this.box(0.09, 0.035, 0.03, hair, -0.1, 0.3, -0.21, head);
  }

  private mat(color: string): THREE.MeshLambertMaterial {
    const m = new THREE.MeshLambertMaterial({ color });
    this.materials.push(m);
    return m;
  }

  private box(
    w: number,
    h: number,
    d: number,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    parent: THREE.Object3D,
  ): THREE.Mesh {
    const geometry = new THREE.BoxGeometry(w, h, d);
    this.geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    parent.add(mesh);
    return mesh;
  }

  setPose(x: number, y: number, z: number, yaw: number): void {
    this.group.position.set(x, y, z);
    this.group.rotation.y = yaw;
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  update(dt: number, moving: boolean, sprinting: boolean): void {
    const d = Math.min(Math.max(dt, 0), 0.1);
    const target = moving ? 1 : 0;
    this.blend += (target - this.blend) * Math.min(1, d * 10);
    if (moving) this.phase += d * (sprinting ? 13.5 : 10.5);
    const swing = Math.sin(this.phase) * this.blend;
    this.legL.rotation.x = swing * 0.72;
    this.legR.rotation.x = -swing * 0.72;
    this.armL.rotation.x = -swing * 0.58;
    this.armR.rotation.x = swing * 0.58;
    this.body.position.y = Math.abs(Math.cos(this.phase)) * 0.035 * this.blend;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }
}
