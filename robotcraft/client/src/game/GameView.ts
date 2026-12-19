import * as THREE from "three";
import { AIR, type Delta } from "shared";
import {
  useStore,
  type AppState,
  type ClientSnapshot,
  type StepEntry,
} from "../state/store.ts";
import { sendPlayerState } from "../state/net.ts";
import { getBlockColor } from "./textures.ts";
import { WorldRenderer } from "./WorldRenderer.ts";
import { PlayerController, type PlayerPose } from "./PlayerController.ts";
import { PlayerAvatar } from "./PlayerAvatar.ts";
import { Effects } from "./effects.ts";
import { Builder, raycastVoxel } from "./Builder.ts";
import { RobotView } from "./RobotView.ts";

/**
 * Orchestrator for the 3D client. Owns the renderer, scene, camera, rAF loop
 * and all DOM input listeners; bridges the zustand store / WebSocket deltas
 * into the world renderer, player controller, builder and robot views.
 */

export interface GameViewCallbacks {
  /** A robot was clicked in the 3D view (select it). */
  onSelectRobot(id: string | null): void;
  /** E (or Enter) pressed while pointer-locked with a robot in front of the player → UI opens the prompt bar addressed to that robot. */
  onRequestPrompt(robotId: string): void;
  onPointerLockChange?(locked: boolean): void;
}

const MOVE_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft", "ShiftRight"]);
const DIGIT_KEYS: Record<string, number> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
  Digit5: 5,
  Digit6: 6,
  Digit7: 7,
  Digit8: 8,
  Digit9: 9,
  Numpad1: 1,
  Numpad2: 2,
  Numpad3: 3,
  Numpad4: 4,
  Numpad5: 5,
  Numpad6: 6,
  Numpad7: 7,
  Numpad8: 8,
  Numpad9: 9,
};
const POSE_REPORT_INTERVAL = 0.08;
const POSE_BIG_JUMP = 2.0;
const ROBOT_PICK_FAR = 14;
/** Max distance for "talk to the robot you are looking at" (press E). */
const ROBOT_TALK_FAR = 6;
/** Fallback proximity radius for talking to a robot standing right in front of you. */
const TALK_NEAR_RADIUS = 3.4;
const TALK_FACING_DOT = 0.2;
const MAX_MOUSE_DELTA = 400;

function cellFromArgs(args: Record<string, unknown>): { x: number; y: number; z: number } | null {
  const { x, y, z } = args;
  if (typeof x === "number" && typeof y === "number" && typeof z === "number" && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return { x, y, z };
  }
  return null;
}

export class GameView {
  private readonly container: HTMLElement;
  private readonly callbacks: GameViewCallbacks;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly canvas: HTMLCanvasElement;
  private readonly scene: THREE.Scene;
  private readonly world: WorldRenderer;
  private readonly player: PlayerController;
  private readonly avatar: PlayerAvatar;
  private readonly effects: Effects;
  private readonly builder: Builder;
  private readonly robots = new Map<string, RobotView>();
  private readonly timer = new THREE.Timer();
  private readonly raycaster = new THREE.Raycaster();
  private readonly screenCenter = new THREE.Vector2(0, 0);
  private readonly resizeObserver: ResizeObserver;
  private readonly unsub: () => void;

  private raf = 0;
  private disposed = false;
  private time = 0;
  private locked = false;
  private pendingSnapshot = false;
  private selectedRobotId: string | null = null;

  /** Spectator pose from `?cam=x,y,z,yawDeg,pitchDeg` (screenshots / map fly-through). */
  private readonly freeCam: PlayerPose | null = null;

  // Step animation cursor (per newest turn, monotonic ids with reset handling)
  private stepTurnId: string | null = null;
  private stepLastId = 0;

  // Player pose reporting
  private lastReported: PlayerPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  private lastReportAt = 0;
  private hasReported = false;
  /** True when the live pose differs from the last reported pose (throttled send pending). */
  private poseDirty = false;
  /** After a teleport (void respawn) keep re-reporting the pose until this time. */
  private resendUntil = 0;

  constructor(container: HTMLElement, callbacks: GameViewCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.freeCam = GameView.parseFreeCam();

    const width = Math.max(1, container.clientWidth || window.innerWidth || 1);
    const height = Math.max(1, container.clientHeight || window.innerHeight || 1);

    // --- Renderer ---
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.canvas = this.renderer.domElement;
    this.canvas.style.position = "absolute";
    this.canvas.style.inset = "0";
    this.canvas.style.width = "100%";
    this.canvas.style.height = "100%";
    this.canvas.style.display = "block";
    this.canvas.style.touchAction = "none";
    container.appendChild(this.canvas);

    // --- Scene graph ---
    this.scene = new THREE.Scene();
    this.world = new WorldRenderer(this.scene); // sky, fog, lights, atlas, chunk group
    this.avatar = new PlayerAvatar();
    this.scene.add(this.avatar.group);
    this.avatar.setVisible(false);
    this.player = new PlayerController(this.world, this.avatar, width / height);
    this.effects = new Effects(this.scene, (x, y, z) => {
      const id = this.world.getBlock(x, y, z);
      return id !== AIR;
    });
    this.builder = new Builder(this.scene, this.world, this.player, () => this.flushPose());

    // --- DOM events ---
    this.canvas.addEventListener("mousedown", this.onMouseDown);
    this.canvas.addEventListener("contextmenu", this.onContextMenu);
    window.addEventListener("mouseup", this.onMouseUp);
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onWindowBlur);
    window.addEventListener("wheel", this.onWheel, { passive: false });
    document.addEventListener("mousemove", this.onMouseMove);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    document.addEventListener("pointerlockerror", this.onPointerLockError);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    // --- Store subscription ---
    this.unsub = useStore.subscribe((state, prev) => this.onStoreChange(state, prev));
    const initial = useStore.getState();
    this.selectedRobotId = initial.selectedRobotId;
    if (initial.snapshotSeq > 0 && initial.snapshot) this.pendingSnapshot = true;
    this.baselineSteps(initial.steps);

    this.timer.connect(document);
    this.timer.update();
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Parses `?cam=x,y,z,yawDeg,pitchDeg` (feet position, angles in degrees). */
  private static parseFreeCam(): PlayerPose | null {
    try {
      const raw = new URLSearchParams(window.location.search).get("cam");
      if (!raw) return null;
      const parts = raw.split(",").map((v) => Number(v.trim()));
      if (parts.length < 5 || parts.some((v) => !Number.isFinite(v))) return null;
      const deg = Math.PI / 180;
      return { x: parts[0], y: parts[1], z: parts[2], yaw: parts[3] * deg, pitch: parts[4] * deg };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Store / snapshot handling
  // -------------------------------------------------------------------------

  private onStoreChange(state: AppState, prev: AppState): void {
    if (this.disposed) return;
    if (state.snapshotSeq !== prev.snapshotSeq) this.pendingSnapshot = true;
    if (state.steps !== prev.steps) this.onSteps(state.steps);
    if (state.selectedRobotId !== prev.selectedRobotId) this.applySelection(state.selectedRobotId);
    if (state.promptOpen && !prev.promptOpen) {
      // Prompt bar opened (Enter or UI button): drop all gameplay input.
      this.player.clearKeys();
      this.builder.setBreakHeld(false);
      if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    }
    if (!state.connected && prev.connected) {
      this.player.clearKeys();
      this.builder.setBreakHeld(false);
    }
  }

  /**
   * Marks every step currently listed for the newest turn as already seen so
   * that (re)loading a snapshot never replays old animations.
   */
  private baselineSteps(steps: StepEntry[]): void {
    if (steps.length === 0) return;
    const cur = steps[steps.length - 1];
    let max = cur.id;
    for (const st of steps) {
      if (st.turnId === cur.turnId && st.id > max) max = st.id;
    }
    this.stepTurnId = cur.turnId;
    this.stepLastId = max;
  }

  private onSteps(steps: StepEntry[]): void {
    if (steps.length === 0) return;
    const cur = steps[steps.length - 1];
    const turnId = cur.turnId;
    // Only look at the contiguous suffix belonging to the newest turn.
    let start = steps.length - 1;
    while (start > 0 && steps[start - 1].turnId === turnId) start--;
    if (turnId !== this.stepTurnId || cur.id < this.stepLastId) {
      // New turn or ids went backwards (reset): restart the cursor.
      this.stepTurnId = turnId;
      this.stepLastId = 0;
    }
    for (let i = start; i < steps.length; i++) {
      const st = steps[i];
      if (st.id <= this.stepLastId) continue;
      this.stepLastId = st.id;
      this.handleStep(st);
    }
  }

  private handleStep(st: StepEntry): void {
    const rv = this.robots.get(st.robotId);
    if (!rv) return;
    if (!st.ok) {
      rv.playAction("error");
      return;
    }
    switch (st.tool) {
      case "mine": {
        const target = cellFromArgs(st.args);
        rv.playAction("mine", target ?? undefined);
        break;
      }
      case "place": {
        const target = cellFromArgs(st.args);
        rv.playAction("place", target ?? undefined);
        break;
      }
      case "say":
      case "craft":
        rv.playAction("say");
        break;
      default:
        break;
    }
  }

  private applySelection(id: string | null): void {
    this.selectedRobotId = id;
    for (const [rid, rv] of this.robots) rv.setSelected(rid === id);
  }

  private loadSnapshot(snap: ClientSnapshot): void {
    this.world.loadWorld(snap.blocks, snap.size);
    this.player.setSpawn(snap.player.x, snap.player.y, snap.player.z);
    this.player.setPose(snap.player);
    this.builder.reset();
    this.effects.clear();

    for (const rv of this.robots.values()) rv.dispose();
    this.robots.clear();

    const state = useStore.getState();
    const selected = state.selectedRobotId;
    this.selectedRobotId = selected;
    for (const r of snap.robots) {
      const rv = new RobotView({ id: r.id, name: r.name, color: r.color });
      rv.teleport(r.x, r.y, r.z, r.facing);
      rv.setSelected(r.id === selected);
      rv.setThinking(state.robots[r.id]?.thinking === true);
      this.robots.set(r.id, rv);
      this.scene.add(rv.group);
    }

    this.baselineSteps(state.steps);

    // Pose reporting baseline: the server already knows the snapshot pose.
    this.lastReported = {
      x: snap.player.x,
      y: snap.player.y,
      z: snap.player.z,
      yaw: snap.player.yaw,
      pitch: snap.player.pitch,
    };
    this.lastReportAt = this.time;
    this.hasReported = true;
    this.poseDirty = false;
    this.resendUntil = 0;

    this.builder.setBreakHeld(false);
  }

  private applyDelta(d: Delta): void {
    if (d.kind === "block") {
      const old = this.world.getBlock(d.x, d.y, d.z);
      if (old === d.id) return;
      this.world.setBlock(d.x, d.y, d.z, d.id);
      if (old !== AIR) this.effects.spawnBurst(d.x, d.y, d.z, getBlockColor(old), 14);
      if (d.id !== AIR) this.effects.spawnBurst(d.x, d.y, d.z, getBlockColor(d.id), 8);
    } else if (d.kind === "robot") {
      const rv = this.robots.get(d.id);
      if (!rv) return;
      const path: Array<[number, number, number]> =
        d.path && d.path.length > 0 ? d.path : [[d.x, d.y, d.z]];
      rv.enqueueMove(path, d.facing);
    }
    // inventory deltas are already applied by the store
  }

  // -------------------------------------------------------------------------
  // Frame loop
  // -------------------------------------------------------------------------

  private readonly frame = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);
    this.timer.update();
    const dt = Math.min(this.timer.getDelta(), 0.1);
    this.time += dt;

    if (this.pendingSnapshot) {
      this.pendingSnapshot = false;
      const snapState = useStore.getState();
      if (snapState.snapshot) this.loadSnapshot(snapState.snapshot);
    }

    // Apply world/robot deltas queued since the last frame.
    const deltas = useStore.getState().drainDeltas();
    for (const d of deltas) this.applyDelta(d);

    const state = useStore.getState();
    for (const [id, rv] of this.robots) {
      rv.setThinking(state.robots[id]?.thinking === true);
    }

    const inputEnabled = this.locked && !state.promptOpen;

    // Until the first snapshot arrives there is no world to stand in: freeze
    // physics (still refresh the camera) instead of letting the player fall.
    // In spectator mode (?cam=...) the pose is pinned and physics is skipped.
    if (this.freeCam) this.player.setPose(this.freeCam);
    else if (this.world.size.x > 0) this.player.update(dt, inputEnabled);
    else this.player.update(0, false);
    const pos = this.player.getPos();
    this.world.setShadowFocus(pos.x, pos.y, pos.z);
    this.builder.update(dt, inputEnabled);
    for (const rv of this.robots.values()) rv.update(dt);
    this.avatar.update(dt, this.player.isMoving(), this.player.isSprinting());
    this.effects.update(dt);
    this.reportPose();

    this.renderer.render(this.scene, this.player.camera);
  };

  private currentPose(): PlayerPose {
    const pos = this.player.getPos();
    return { x: pos.x, y: pos.y, z: pos.z, yaw: this.player.yaw, pitch: this.player.pitch };
  }

  private static poseDelta(pose: PlayerPose, ref: PlayerPose): { moved: number; turned: number } {
    return {
      moved: Math.abs(pose.x - ref.x) + Math.abs(pose.y - ref.y) + Math.abs(pose.z - ref.z),
      turned: Math.abs(pose.yaw - ref.yaw) + Math.abs(pose.pitch - ref.pitch),
    };
  }

  private sendPose(pose: PlayerPose): void {
    this.lastReported = pose;
    this.lastReportAt = this.time;
    this.poseDirty = false;
    useStore.getState().updatePlayerPose(pose);
    sendPlayerState(pose.x, pose.y, pose.z, pose.yaw, pose.pitch);
  }

  /** Throttled pose reporting (~80 ms) plus an immediate send on big jumps. */
  private reportPose(): void {
    if (this.freeCam) return;
    const pose = this.currentPose();
    if (!this.hasReported) {
      this.lastReported = pose;
      this.lastReportAt = this.time;
      this.hasReported = true;
      return;
    }
    const { moved, turned } = GameView.poseDelta(pose, this.lastReported);
    if (moved >= 0.0005 || turned >= 0.0005) this.poseDirty = true;
    const bigJump = moved > POSE_BIG_JUMP;
    if (bigJump) {
      // The server speed-checks player_state, so a respawn teleport can be
      // rejected at first; keep re-reporting the pose so it lands as soon as
      // the server's speed window allows it.
      this.resendUntil = this.time + 12;
    }
    const resending = this.time < this.resendUntil;
    if (!this.poseDirty && !resending) return;
    const due = this.time - this.lastReportAt >= POSE_REPORT_INTERVAL;
    if (!due && !bigJump) return;
    this.sendPose(pose);
  }

  /**
   * Reports the live pose right away if it differs from the last report.
   * Called just before build_* requests so the server's reach check uses the
   * player's current position.
   */
  private flushPose(): void {
    if (!this.hasReported) return;
    const pose = this.currentPose();
    const { moved, turned } = GameView.poseDelta(pose, this.lastReported);
    if (moved < 0.0005 && turned < 0.0005) return;
    if (moved > POSE_BIG_JUMP) this.resendUntil = this.time + 12;
    this.sendPose(pose);
  }

  // -------------------------------------------------------------------------
  // Input handlers
  // -------------------------------------------------------------------------

  private requestLock(): void {
    try {
      const result = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      /* pointer lock can fail transiently (e.g. too soon after Esc) */
    }
  }

  private readonly onMouseDown = (e: MouseEvent): void => {
    if (this.disposed) return;
    const promptOpen = useStore.getState().promptOpen;
    if (!this.locked) {
      if (e.button === 0 && !promptOpen) {
        // With the cursor visible, clicking directly on a robot selects it
        // (no pointer lock). Clicking anywhere else captures the mouse.
        const clicked = this.pickRobotFromPointer(e.clientX, e.clientY);
        if (clicked) {
          this.applySelection(clicked);
          this.callbacks.onSelectRobot(clicked);
          return;
        }
        e.preventDefault();
        this.requestLock();
      }
      return;
    }
    if (promptOpen) return;
    if (e.button === 0) {
      e.preventDefault();
      const id = this.pickRobot();
      if (id) {
        // Clicking a robot selects it (and does not start breaking behind it).
        this.applySelection(id);
        this.callbacks.onSelectRobot(id);
        return;
      }
      this.builder.setBreakHeld(true);
    } else if (e.button === 2) {
      e.preventDefault();
      this.builder.place();
    }
  };

  private readonly onMouseUp = (e: MouseEvent): void => {
    if (e.button === 0) this.builder.setBreakHeld(false);
  };

  private readonly onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (!this.locked || this.disposed) return;
    if (useStore.getState().promptOpen) return;
    let dx = e.movementX || 0;
    let dy = e.movementY || 0;
    // Guard against freak pointer-lock jumps some browsers emit.
    if (Math.abs(dx) > MAX_MOUSE_DELTA) dx = 0;
    if (Math.abs(dy) > MAX_MOUSE_DELTA) dy = 0;
    if (dx !== 0 || dy !== 0) this.player.handleMouseMove(dx, dy);
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (this.disposed || !this.locked) return;
    if (useStore.getState().promptOpen) return;
    const code = e.code;

    if (code === "KeyE" || code === "Enter" || code === "NumpadEnter") {
      if (e.repeat) return;
      e.preventDefault();
      this.requestTalk();
      return;
    }

    if (code === "KeyV") {
      if (!e.repeat) this.player.toggleThirdPerson();
      return;
    }

    const digit = DIGIT_KEYS[code];
    if (digit !== undefined) {
      if (!e.repeat) useStore.getState().setSelectedSlot(digit - 1);
      return;
    }

    if (MOVE_KEYS.has(code)) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (code === "Space") e.preventDefault();
      if (!e.repeat) this.player.setKey(code, true);
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.player.setKey(e.code, false);
  };

  private readonly onWindowBlur = (): void => {
    this.player.clearKeys();
    this.builder.setBreakHeld(false);
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (this.disposed || !this.locked) return;
    if (useStore.getState().promptOpen) return;
    if (e.deltaY === 0) return;
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    const slot = useStore.getState().selectedSlot;
    useStore.getState().setSelectedSlot((slot + dir + 9) % 9);
  };

  private readonly onPointerLockChange = (): void => {
    if (this.disposed) return;
    const isLocked = document.pointerLockElement === this.canvas;
    if (isLocked === this.locked) return;
    this.locked = isLocked;
    this.player.setLocked(isLocked);
    if (!isLocked) {
      this.player.clearKeys();
      this.builder.setBreakHeld(false);
    }
    this.callbacks.onPointerLockChange?.(isLocked);
  };

  private readonly onPointerLockError = (): void => {
    if (this.disposed) return;
    if (this.locked) {
      this.locked = false;
      this.player.setLocked(false);
      this.callbacks.onPointerLockChange?.(false);
    }
  };

  /** Raycast against robot meshes along the given NDC direction (with block occlusion). */
  private pickRobotAt(ndc: THREE.Vector2, maxDist: number = ROBOT_PICK_FAR): string | null {
    if (this.robots.size === 0) return null;
    const targets: THREE.Object3D[] = [];
    for (const rv of this.robots.values()) {
      rv.group.updateMatrixWorld(true);
      targets.push(rv.group);
    }
    const camera = this.player.camera;
    camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, camera);
    this.raycaster.near = 0;
    this.raycaster.far = maxDist;
    const hits = this.raycaster.intersectObjects(targets, true);
    if (hits.length === 0) return null;

    const first = hits[0];
    let robotId: string | null = null;
    let obj: THREE.Object3D | null = first.object;
    while (obj) {
      const id = obj.userData.robotId;
      if (typeof id === "string") {
        robotId = id;
        break;
      }
      obj = obj.parent;
    }
    if (!robotId) return null;

    // A wall between the camera and the robot blocks selection: test block
    // occlusion along the same pick ray.
    const ray = this.raycaster.ray;
    const blockHit = raycastVoxel(
      this.world,
      ray.origin.x,
      ray.origin.y,
      ray.origin.z,
      ray.direction.x,
      ray.direction.y,
      ray.direction.z,
      Math.min(first.distance, maxDist),
    );
    if (blockHit && blockHit.dist < first.distance - 0.05) return null;

    return robotId;
  }

  /**
   * The robot the player wants to talk to: the one under the crosshair within
   * talking range, or otherwise the nearest robot standing right in front of
   * the player. Null when no robot is in front.
   */
  private pickTalkTarget(): string | null {
    if (this.robots.size === 0) return null;
    const looked = this.pickRobotAt(this.screenCenter, ROBOT_TALK_FAR);
    if (looked) return looked;

    const pos = this.player.getPos();
    const dir = this.player.getDir();
    const hlen = Math.hypot(dir.x, dir.z) || 1;
    const fx = dir.x / hlen;
    const fz = dir.z / hlen;
    let best: string | null = null;
    let bestDist = TALK_NEAR_RADIUS;
    for (const [id, rv] of this.robots) {
      const p = rv.group.position;
      const dx = p.x - pos.x;
      const dz = p.z - pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > bestDist || Math.abs(p.y - pos.y) > 2.2) continue;
      if (dist > 0.3 && (dx * fx + dz * fz) / dist < TALK_FACING_DOT) continue;
      best = id;
      bestDist = dist;
    }
    return best;
  }

  /** E / Enter: talk to the robot in front of the player (opens the prompt bar addressed to it). */
  private requestTalk(): void {
    const id = this.pickTalkTarget();
    if (!id) {
      useStore.setState({
        lastReject: {
          reason: "No robot in front of you — walk up to a robot, look at it, then press E.",
          ts: Date.now(),
        },
      });
      return;
    }
    this.player.clearKeys();
    this.builder.setBreakHeld(false);
    this.applySelection(id);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.callbacks.onRequestPrompt(id);
  }

  /** Center-screen raycast against robot meshes (used while pointer-locked). */
  private pickRobot(): string | null {
    return this.pickRobotAt(this.screenCenter);
  }

  /** Cursor raycast against robot meshes (used when not pointer-locked, so clicking a robot with the mouse selects it). */
  private pickRobotFromPointer(clientX: number, clientY: number): string | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    return this.pickRobotAt(ndc);
  }

  private handleResize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w <= 0 || h <= 0) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.player.camera.aspect = w / h;
    this.player.camera.updateProjectionMatrix();
  }

  // -------------------------------------------------------------------------
  // Disposal
  // -------------------------------------------------------------------------

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.unsub();
    this.resizeObserver.disconnect();

    this.canvas.removeEventListener("mousedown", this.onMouseDown);
    this.canvas.removeEventListener("contextmenu", this.onContextMenu);
    window.removeEventListener("mouseup", this.onMouseUp);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onWindowBlur);
    window.removeEventListener("wheel", this.onWheel);
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    document.removeEventListener("pointerlockerror", this.onPointerLockError);

    if (document.pointerLockElement === this.canvas) document.exitPointerLock();

    for (const rv of this.robots.values()) rv.dispose();
    this.robots.clear();
    this.builder.dispose();
    this.effects.dispose();
    this.avatar.dispose();
    this.world.dispose();
    this.player.dispose();
    this.timer.dispose();
    this.renderer.dispose();
    try {
      this.renderer.forceContextLoss();
    } catch {
      /* ignore */
    }
    if (this.canvas.parentElement === this.container) this.container.removeChild(this.canvas);
  }
}
