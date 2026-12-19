/**
 * WorldSim: the authoritative simulation for RobotCraft.
 *
 * - Block storage: Uint8Array, index = x + SX * (z + SZ * y).
 * - Robots occupy a feet cell (x, y, z) and a head cell (x, y + 1, z); the player is
 *   continuous with an AABB (PLAYER_HALF_WIDTH x PLAYER_HEIGHT).
 * - Every state-changing action is validated, applied atomically, and produces
 *   deltas (for 3D clients) plus a compact event (for the event log / action feed).
 *   Failed actions return a normal ToolResult error with cost 0 and change nothing.
 * - Player build actions (`build_break` / `build_place`) and robot MCP tool calls
 *   both go through `apply()` so the rules are identical for both actors.
 */
import {
  AIR,
  BLOCKS,
  BLOCK_BY_NAME,
  DEFAULT_SEED,
  MOVE_MAX_STEPS,
  MAX_PLAYER_SPEED,
  PLAYER_EYE_HEIGHT,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  PLAYER_NAME,
  PLAYER_PLACE_MARGIN,
  PLAYER_REACH,
  PLAYER_STATE_SLACK,
  RECIPES,
  RECIPE_NAMES,
  ROBOT_DEFS,
  ROBOT_REACH,
  SAY_MAX_LEN,
  WORLD_SIZE,
  inventoryAdd,
  isPlaceableItem,
  makeError,
  makeOk,
  tierRequirementText,
  toolTier,
  toolTierLabel,
} from "shared";
import type {
  Delta,
  Facing,
  Inventory,
  PlayerInfo,
  RobotDef,
  RobotInfo,
  SaveData,
  SimErrorCode,
  ToolResult,
} from "shared";
import type {
  ActorRef,
  ApplyResult,
  IWorldSim,
  PlayerStateReport,
  SimEvent,
  WorldAction,
} from "../contracts.ts";
import { findPath, isSolidId, facingFromDelta, standingY } from "./pathfind.ts";
import type { PathWorld } from "./pathfind.ts";
import { generateTerrain } from "./terrain.ts";
import type { WorldSize } from "./terrain.ts";
import { formatObservation } from "./observation.ts";

const PLAYER_AABB_INSET = 0.001;
const PLAYER_VERTICAL_SPEED = 30;
const PLAYER_VERTICAL_SLACK = 1.5;
const MIN_PLAYER_DT = 0.03;
const CRAFT_MIN_COUNT = 1;
const CRAFT_MAX_COUNT = 8;

type RobotActor = { kind: "robot"; id: string; robot: RobotInfo };
type PlayerActor = { kind: "player"; id: "player"; player: PlayerInfo };
type AnyActor = RobotActor | PlayerActor;

interface HandlerOutcome {
  result: ToolResult;
  deltas: Delta[];
  event: SimEvent | null;
  /** A cost-0 success that changed nothing (move_to while already on the target column). */
  noop?: boolean;
}

function distanceToBlock(origin: [number, number, number], x: number, y: number, z: number): number {
  return Math.hypot(origin[0] - (x + 0.5), origin[1] - (y + 0.5), origin[2] - (z + 0.5));
}

function outOfReachMessage(x: number, y: number, z: number, dist: number, reach: number): string {
  return `Block (${x},${y},${z}) is ${dist.toFixed(1)} blocks away; reach is ${reach.toFixed(1)}.`;
}

export interface WorldSimInit {
  seed: number;
  size: WorldSize;
  rev: number;
  blocks: Uint8Array;
  robots: Map<string, RobotInfo>;
  player: PlayerInfo;
}

export class WorldSim implements IWorldSim {
  readonly seed: number;
  readonly size: WorldSize;
  private blocks: Uint8Array;
  private robots: Map<string, RobotInfo>;
  private player: PlayerInfo;
  private _rev: number;
  private pendingDeltas: Delta[] = [];
  private lastPlayerStateAt: number;

  private constructor(init: WorldSimInit) {
    this.seed = init.seed;
    this.size = { ...init.size };
    this._rev = init.rev;
    this.blocks = init.blocks;
    this.robots = init.robots;
    this.player = init.player;
    this.lastPlayerStateAt = Date.now();
  }

  // -------------------------------------------------------------------------
  // Construction / persistence
  // -------------------------------------------------------------------------

  static createNew(
    seed: number,
    robotDefs: RobotDef[] = ROBOT_DEFS,
    size: { x: number; y: number; z: number } = { x: WORLD_SIZE.x, y: WORLD_SIZE.y, z: WORLD_SIZE.z },
  ): WorldSim {
    const gen = generateTerrain(seed, size, robotDefs);
    const robots = new Map<string, RobotInfo>();
    for (const r of gen.robots) {
      robots.set(r.id, { ...r, inventory: { ...r.inventory } });
    }
    return new WorldSim({
      seed,
      size: { ...size },
      rev: 0,
      blocks: gen.blocks,
      robots,
      player: { ...gen.player, inventory: { ...gen.player.inventory } },
    });
  }

  static fromSave(save: SaveData): WorldSim {
    const size = save.size;
    if (
      !size ||
      !Number.isInteger(size.x) ||
      !Number.isInteger(size.y) ||
      !Number.isInteger(size.z) ||
      size.x < 1 ||
      size.y < 1 ||
      size.z < 1
    ) {
      throw new Error("Invalid save: bad world size.");
    }
    const expected = size.x * size.y * size.z;
    const raw = save.blocks;
    if (!raw || typeof raw.length !== "number" || raw.length !== expected) {
      throw new Error(
        `Invalid save: expected ${expected} blocks for ${size.x}x${size.y}x${size.z}, got ${raw ? raw.length : 0}.`,
      );
    }
    const blocks = raw instanceof Uint8Array ? new Uint8Array(raw) : Uint8Array.from(raw as ArrayLike<number>);
    const robots = new Map<string, RobotInfo>();
    for (const r of save.robots ?? []) {
      robots.set(r.id, {
        id: r.id,
        name: r.name,
        color: r.color,
        x: r.x,
        y: r.y,
        z: r.z,
        facing: r.facing ?? "north",
        inventory: { ...(r.inventory ?? {}) },
      });
    }
    const p = save.player;
    const player: PlayerInfo = {
      name: p?.name ?? PLAYER_NAME,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw ?? 0,
      pitch: p.pitch ?? 0,
      inventory: { ...(p.inventory ?? {}) },
    };
    return new WorldSim({
      seed: save.seed ?? DEFAULT_SEED,
      size: { x: size.x, y: size.y, z: size.z },
      rev: save.rev ?? 0,
      blocks,
      robots,
      player,
    });
  }

  serialize(): SaveData {
    return {
      seed: this.seed,
      size: { ...this.size },
      rev: this._rev,
      blocks: new Uint8Array(this.blocks),
      robots: this.getRobots(),
      player: this.getPlayer(),
    };
  }

  // -------------------------------------------------------------------------
  // Basic accessors
  // -------------------------------------------------------------------------

  get rev(): number {
    return this._rev;
  }

  getBlock(x: number, y: number, z: number): number {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const zi = Math.floor(z);
    const { x: sx, y: sy, z: sz } = this.size;
    if (xi < 0 || xi >= sx || yi < 0 || yi >= sy || zi < 0 || zi >= sz) return AIR;
    return this.blocks[xi + sx * (zi + sz * yi)];
  }

  private setBlock(x: number, y: number, z: number, id: number): void {
    const { x: sx, z: sz } = this.size;
    this.blocks[x + sx * (z + sz * y)] = id;
  }

  private inBounds(x: number, y: number, z: number): boolean {
    return (
      x >= 0 && x < this.size.x && y >= 0 && y < this.size.y && z >= 0 && z < this.size.z
    );
  }

  private boundsText(): string {
    const { x: sx, y: sy, z: sz } = this.size;
    return `x 0-${sx - 1}, y 0-${sy - 1}, z 0-${sz - 1}`;
  }

  private copyRobot(r: RobotInfo): RobotInfo {
    return {
      id: r.id,
      name: r.name,
      color: r.color,
      x: r.x,
      y: r.y,
      z: r.z,
      facing: r.facing,
      inventory: { ...r.inventory },
    };
  }

  getRobot(id: string): RobotInfo | undefined {
    const r = this.robots.get(id);
    return r ? this.copyRobot(r) : undefined;
  }

  getRobots(): RobotInfo[] {
    const out: RobotInfo[] = [];
    for (const r of this.robots.values()) out.push(this.copyRobot(r));
    return out;
  }

  getPlayer(): PlayerInfo {
    return { ...this.player, inventory: { ...this.player.inventory } };
  }

  /**
   * The standing cell y for column (x, z): the lowest y in [1, SY - 2] with feet and
   * head cells non-solid and a solid block underneath. Returns -1 if not standable.
   * Ground columns under a leaf canopy are standable at ground level; a trunk column's
   * standing cell is on top of the canopy.
   */
  standableY(x: number, z: number): number {
    return standingY(this, x, z);
  }

  drainDeltas(): Delta[] {
    const out = this.pendingDeltas;
    this.pendingDeltas = [];
    return out;
  }

  // -------------------------------------------------------------------------
  // Observation
  // -------------------------------------------------------------------------

  observeText(robotId: string, radius: number): string {
    const robot = this.getRobot(robotId);
    if (!robot) throw new Error(`Unknown robot: ${robotId}`);
    return formatObservation(
      {
        size: this.size,
        getBlock: (x, y, z) => this.getBlock(x, y, z),
        robot,
        robots: this.getRobots(),
        player: this.getPlayer(),
      },
      radius,
    );
  }

  // -------------------------------------------------------------------------
  // Player position validation
  // -------------------------------------------------------------------------

  updatePlayerState(s: PlayerStateReport, nowMs?: number): boolean {
    if (!s || typeof s !== "object") return false;
    const { x, y, z, yaw, pitch } = s;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof z !== "number" ||
      typeof yaw !== "number" ||
      typeof pitch !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      !Number.isFinite(yaw) ||
      !Number.isFinite(pitch)
    ) {
      return false;
    }
    const { x: sx, y: sy, z: sz } = this.size;
    if (x < 0 || x >= sx || z < 0 || z >= sz || y < -4 || y > sy + 8) return false;
    if (this.playerAabbOverlapsSolid(x, y, z)) return false;

    const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
    const dt = Math.max(MIN_PLAYER_DT, (now - this.lastPlayerStateAt) / 1000);
    const last = this.player;
    const horizontal = Math.hypot(x - last.x, z - last.z);
    if (horizontal > MAX_PLAYER_SPEED * dt + PLAYER_STATE_SLACK) return false;
    if (Math.abs(y - last.y) > PLAYER_VERTICAL_SPEED * dt + PLAYER_VERTICAL_SLACK) return false;

    this.player.x = x;
    this.player.y = y;
    this.player.z = z;
    this.player.yaw = yaw;
    this.player.pitch = pitch;
    this.lastPlayerStateAt = now;
    return true;
  }

  private playerAabbOverlapsSolid(x: number, y: number, z: number): boolean {
    const minX = x - PLAYER_HALF_WIDTH + PLAYER_AABB_INSET;
    const maxX = x + PLAYER_HALF_WIDTH - PLAYER_AABB_INSET;
    const minY = y + PLAYER_AABB_INSET;
    const maxY = y + PLAYER_HEIGHT - PLAYER_AABB_INSET;
    const minZ = z - PLAYER_HALF_WIDTH + PLAYER_AABB_INSET;
    const maxZ = z + PLAYER_HALF_WIDTH - PLAYER_AABB_INSET;
    const x0 = Math.floor(minX);
    const x1 = Math.floor(maxX - 1e-9);
    const y0 = Math.floor(minY);
    const y1 = Math.floor(maxY - 1e-9);
    const z0 = Math.floor(minZ);
    const z1 = Math.floor(maxZ - 1e-9);
    for (let by = y0; by <= y1; by++) {
      for (let bz = z0; bz <= z1; bz++) {
        for (let bx = x0; bx <= x1; bx++) {
          if (isSolidId(this.getBlock(bx, by, bz))) return true;
        }
      }
    }
    return false;
  }

  private cellIntersectsPlayerAabb(x: number, y: number, z: number): boolean {
    const p = this.player;
    const hw = PLAYER_HALF_WIDTH + PLAYER_PLACE_MARGIN;
    return (
      p.x - hw < x + 1 &&
      p.x + hw > x &&
      p.y < y + 1 &&
      p.y + PLAYER_HEIGHT > y &&
      p.z - hw < z + 1 &&
      p.z + hw > z
    );
  }

  // -------------------------------------------------------------------------
  // apply()
  // -------------------------------------------------------------------------

  apply(actor: ActorRef, action: WorldAction): ApplyResult {
    const resolved = this.resolveActor(actor);
    if (!resolved) {
      const id = actor && typeof actor === "object" ? String((actor as { id?: unknown }).id ?? "") : "";
      return { result: makeError("BAD_ARGUMENT", `Unknown robot: ${id}.`), deltas: [], event: null };
    }

    let outcome: HandlerOutcome;
    switch (action.type) {
      case "move_to":
        outcome = this.applyMoveTo(resolved, action.x, action.z);
        break;
      case "mine":
        outcome = this.applyMine(resolved, action.x, action.y, action.z);
        break;
      case "place":
        outcome = this.applyPlace(resolved, action.x, action.y, action.z, action.block);
        break;
      case "craft":
        outcome = this.applyCraft(resolved, action.recipe, action.count);
        break;
      case "say":
        outcome = this.applySay(resolved, action.text);
        break;
      default: {
        const t = (action as { type?: unknown }).type;
        return { result: makeError("BAD_ARGUMENT", `Unknown action type: ${String(t)}.`), deltas: [], event: null };
      }
    }

    if (!outcome.result.ok) {
      return { result: outcome.result, deltas: [], event: null };
    }
    if (outcome.noop) {
      return { result: outcome.result, deltas: [], event: null };
    }
    this._rev += 1;
    this.pendingDeltas.push(...outcome.deltas);
    return { result: outcome.result, deltas: outcome.deltas, event: outcome.event };
  }

  private resolveActor(actor: ActorRef): AnyActor | null {
    if (!actor || typeof actor !== "object") return null;
    if (actor.kind === "robot") {
      const robot = this.robots.get(actor.id);
      if (!robot) return null;
      return { kind: "robot", id: robot.id, robot };
    }
    if (actor.kind === "player") {
      return { kind: "player", id: "player", player: this.player };
    }
    return null;
  }

  private actorId(a: AnyActor): string {
    return a.kind === "robot" ? a.robot.id : "player";
  }

  private actorInventory(a: AnyActor): Inventory {
    return a.kind === "robot" ? a.robot.inventory : a.player.inventory;
  }

  private reachInfo(a: AnyActor): { reach: number; origin: [number, number, number] } {
    if (a.kind === "robot") {
      const r = a.robot;
      return { reach: ROBOT_REACH, origin: [r.x + 0.5, r.y + 1, r.z + 0.5] };
    }
    const p = a.player;
    return { reach: PLAYER_REACH, origin: [p.x, p.y + PLAYER_EYE_HEIGHT, p.z] };
  }

  private checkReach(a: AnyActor, x: number, y: number, z: number): ToolResult | null {
    const { reach, origin } = this.reachInfo(a);
    const dist = distanceToBlock(origin, x, y, z);
    if (dist > reach + 1e-9) {
      return makeError("OUT_OF_REACH", outOfReachMessage(x, y, z, dist, reach));
    }
    return null;
  }

  private fail(code: SimErrorCode, message: string): HandlerOutcome {
    return { result: makeError(code, message), deltas: [], event: null };
  }

  // -------------------------------------------------------------------------
  // move_to
  // -------------------------------------------------------------------------

  private pathWorldFor(robotId: string): PathWorld {
    const blocked = new Set<string>();
    for (const r of this.robots.values()) {
      if (r.id !== robotId) blocked.add(`${r.x},${r.z}`);
    }
    const pcolX = Math.floor(this.player.x);
    const pcolZ = Math.floor(this.player.z);
    return {
      size: this.size,
      getBlock: (x, y, z) => this.getBlock(x, y, z),
      isColumnBlocked: (x, z) => (x === pcolX && z === pcolZ) || blocked.has(`${x},${z}`),
    };
  }

  private applyMoveTo(a: AnyActor, x: number, z: number): HandlerOutcome {
    if (a.kind !== "robot") {
      return this.fail("BAD_ARGUMENT", "move_to is only available to robots.");
    }
    if (!Number.isInteger(x) || !Number.isInteger(z)) {
      return this.fail("BAD_ARGUMENT", "Target column coordinates must be integers.");
    }
    const { x: sx, z: sz } = this.size;
    if (x < 0 || x >= sx || z < 0 || z >= sz) {
      return this.fail(
        "BAD_ARGUMENT",
        `Target column (${x},${z}) is outside the world (x 0-${sx - 1}, z 0-${sz - 1}).`,
      );
    }
    const robot = a.robot;
    if (robot.x === x && robot.z === z) {
      return {
        result: makeOk(0, {
          path: [],
          moved_to: [robot.x, robot.y, robot.z],
          arrived: true,
          steps_left: 0,
        }),
        deltas: [],
        event: null,
        noop: true,
      };
    }
    if (this.standableY(x, z) < 0) {
      return this.fail(
        "UNREACHABLE",
        `Column (${x},${z}) has no standable cell (needs a solid block with two free cells above).`,
      );
    }
    for (const other of this.robots.values()) {
      if (other.id !== robot.id && other.x === x && other.z === z) {
        return this.fail("UNREACHABLE", `Column (${x},${z}) is occupied by ${other.name} (${other.id}).`);
      }
    }
    const playerColX = Math.floor(this.player.x);
    const playerColZ = Math.floor(this.player.z);
    if (x === playerColX && z === playerColZ) {
      return this.fail("UNREACHABLE", `Column (${x},${z}) is occupied by the player.`);
    }

    const pathWorld = this.pathWorldFor(robot.id);
    const found = findPath(pathWorld, { x: robot.x, y: robot.y, z: robot.z }, { x, z });
    if (!found.found) {
      return this.fail(
        "UNREACHABLE",
        `No path from (${robot.x},${robot.y},${robot.z}) to column (${x},${z}).`,
      );
    }
    const full = found.path;
    if (full.length === 0) {
      // Defensive: findPath only returns an empty path when start == goal, handled above.
      return {
        result: makeOk(0, {
          path: [],
          moved_to: [robot.x, robot.y, robot.z],
          arrived: true,
          steps_left: 0,
        }),
        deltas: [],
        event: null,
        noop: true,
      };
    }

    const prefix = full.slice(0, MOVE_MAX_STEPS);
    const stepsLeft = full.length - prefix.length;
    const finalCell = prefix[prefix.length - 1];
    const [fx, fy, fz] = finalCell;
    const prevCell: [number, number, number] =
      prefix.length >= 2 ? prefix[prefix.length - 2] : [robot.x, robot.y, robot.z];
    const facing: Facing = facingFromDelta(fx - prevCell[0], fz - prevCell[2]) ?? robot.facing;
    const arrived = fx === x && fz === z;

    robot.x = fx;
    robot.y = fy;
    robot.z = fz;
    robot.facing = facing;

    const deltas: Delta[] = [
      { kind: "robot", id: robot.id, x: fx, y: fy, z: fz, facing, path: prefix.map((c) => [c[0], c[1], c[2]]) },
    ];
    const event: SimEvent = {
      kind: "move_to",
      payload: { moved_to: [fx, fy, fz], arrived, steps_left: stepsLeft, path: prefix.map((c) => [c[0], c[1], c[2]]) },
    };
    return {
      result: makeOk(1, { path: prefix, moved_to: [fx, fy, fz], arrived, steps_left: stepsLeft }),
      deltas,
      event,
    };
  }

  // -------------------------------------------------------------------------
  // mine
  // -------------------------------------------------------------------------

  private applyMine(a: AnyActor, x: number, y: number, z: number): HandlerOutcome {
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
      return this.fail("BAD_ARGUMENT", "Block coordinates must be integers.");
    }
    if (!this.inBounds(x, y, z)) {
      return this.fail("BAD_ARGUMENT", `Block (${x},${y},${z}) is outside the world (${this.boundsText()}).`);
    }
    const id = this.getBlock(x, y, z);
    if (id === AIR) {
      return this.fail("BAD_ARGUMENT", `There is no block at (${x},${y},${z}).`);
    }
    const block = BLOCKS[id];
    if (!block) {
      return this.fail("BAD_ARGUMENT", `Block (${x},${y},${z}) has an unknown block id ${id}.`);
    }

    const reachErr = this.checkReach(a, x, y, z);
    if (reachErr) return { result: reachErr, deltas: [], event: null };

    if (!Number.isFinite(block.minTier)) {
      return this.fail("UNBREAKABLE", `Block ${block.name} at (${x},${y},${z}) is unbreakable.`);
    }
    const inv = this.actorInventory(a);
    const tier = toolTier(inv);
    if (tier < block.minTier) {
      return this.fail(
        "TOO_HARD",
        `Cannot break ${block.name} at (${x},${y},${z}): ${tierRequirementText(block)}; your tool is tier ${toolTierLabel(tier)}.`,
      );
    }

    // Mutate: block -> air, drops -> actor inventory, settle robots.
    this.setBlock(x, y, z, AIR);
    const dropped: Record<string, number> = {};
    for (const drop of block.drops) {
      if (drop.count <= 0) continue;
      inventoryAdd(inv, drop.item, drop.count);
      dropped[drop.item] = (dropped[drop.item] ?? 0) + drop.count;
    }
    const fellDeltas = this.settleRobots();
    const actorId = this.actorId(a);
    const inventoryDelta: Record<string, number> = { ...dropped };

    const deltas: Delta[] = [
      { kind: "block", x, y, z, id: AIR },
      { kind: "inventory", actor: actorId, items: { ...inv } },
      ...fellDeltas,
    ];
    const event: SimEvent = {
      kind: "mine",
      payload: { block: block.name, position: [x, y, z], dropped: { ...dropped } },
    };
    return {
      result: makeOk(1, {
        block: block.name,
        dropped,
        inventory_delta: inventoryDelta,
        position: [x, y, z],
      }),
      deltas,
      event,
    };
  }

  /**
   * Any robot whose support block (directly below its feet) is no longer solid falls
   * straight down to the nearest solid block BELOW its current feet (newY = highest
   * solid y < current feet, + 1; clamped to the lowest floor y = 1 if there is none).
   * It never moves upward into a canopy above it. Emits a robot delta for every robot
   * that fell.
   */
  private settleRobots(): Delta[] {
    const out: Delta[] = [];
    for (const r of this.robots.values()) {
      const supportY = r.y - 1;
      const support = supportY >= 0 ? this.getBlock(r.x, supportY, r.z) : AIR;
      if (isSolidId(support)) continue;
      let solidBelow = -1;
      for (let y = r.y - 1; y >= 0; y--) {
        if (isSolidId(this.getBlock(r.x, y, r.z))) {
          solidBelow = y;
          break;
        }
      }
      const newY = solidBelow >= 0 ? solidBelow + 1 : 1;
      if (newY < r.y) {
        r.y = newY;
        out.push({ kind: "robot", id: r.id, x: r.x, y: newY, z: r.z, facing: r.facing });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // place
  // -------------------------------------------------------------------------

  private hasAdjacentBlock(x: number, y: number, z: number): boolean {
    return (
      this.getBlock(x + 1, y, z) !== AIR ||
      this.getBlock(x - 1, y, z) !== AIR ||
      this.getBlock(x, y + 1, z) !== AIR ||
      this.getBlock(x, y - 1, z) !== AIR ||
      this.getBlock(x, y, z + 1) !== AIR ||
      this.getBlock(x, y, z - 1) !== AIR
    );
  }

  private applyPlace(a: AnyActor, x: number, y: number, z: number, blockName: string): HandlerOutcome {
    if (typeof blockName !== "string" || !isPlaceableItem(blockName)) {
      const placeables = BLOCKS.filter((b) => b.placeable).map((b) => b.name).join(", ");
      return this.fail(
        "BAD_ARGUMENT",
        `Block "${String(blockName)}" cannot be placed. Placeable blocks: ${placeables}.`,
      );
    }
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
      return this.fail("BAD_ARGUMENT", "Cell coordinates must be integers.");
    }
    if (!this.inBounds(x, y, z)) {
      return this.fail("BAD_ARGUMENT", `Cell (${x},${y},${z}) is outside the world (${this.boundsText()}).`);
    }
    const existing = this.getBlock(x, y, z);
    if (existing !== AIR) {
      const existingName = BLOCKS[existing]?.name ?? `block ${existing}`;
      return this.fail("BLOCKED", `Cell (${x},${y},${z}) is already occupied by ${existingName}.`);
    }
    const reachErr = this.checkReach(a, x, y, z);
    if (reachErr) return { result: reachErr, deltas: [], event: null };
    if (!this.hasAdjacentBlock(x, y, z)) {
      return this.fail(
        "NOT_ADJACENT",
        `Cell (${x},${y},${z}) is not adjacent to any block; place it against an existing block.`,
      );
    }
    for (const r of this.robots.values()) {
      if (r.x === x && r.z === z && (r.y === y || r.y + 1 === y)) {
        return this.fail(
          "TARGET_OCCUPIED",
          `Cell (${x},${y},${z}) is occupied by robot ${r.name} (${r.id}).`,
        );
      }
    }
    if (this.cellIntersectsPlayerAabb(x, y, z)) {
      return this.fail("TARGET_OCCUPIED", `Cell (${x},${y},${z}) is occupied: the player is standing there.`);
    }
    const inv = this.actorInventory(a);
    if ((inv[blockName] ?? 0) < 1) {
      return this.fail("NO_ITEM", `You have no ${blockName} to place.`);
    }

    const def = BLOCK_BY_NAME[blockName];
    inventoryAdd(inv, blockName, -1);
    this.setBlock(x, y, z, def.id);

    const actorId = this.actorId(a);
    const inventoryDelta: Record<string, number> = { [blockName]: -1 };
    const deltas: Delta[] = [
      { kind: "block", x, y, z, id: def.id },
      { kind: "inventory", actor: actorId, items: { ...inv } },
    ];
    const event: SimEvent = {
      kind: "place",
      payload: { placed: blockName, position: [x, y, z], inventory_delta: { ...inventoryDelta } },
    };
    return {
      result: makeOk(1, {
        placed: blockName,
        position: [x, y, z],
        inventory_delta: inventoryDelta,
      }),
      deltas,
      event,
    };
  }

  // -------------------------------------------------------------------------
  // craft
  // -------------------------------------------------------------------------

  private applyCraft(a: AnyActor, recipeName: string, count: number): HandlerOutcome {
    if (typeof recipeName !== "string" || !Object.prototype.hasOwnProperty.call(RECIPES, recipeName)) {
      return this.fail(
        "BAD_ARGUMENT",
        `Unknown recipe "${String(recipeName)}". Recipes: ${RECIPE_NAMES.join(", ")}.`,
      );
    }
    if (!Number.isInteger(count) || count < CRAFT_MIN_COUNT || count > CRAFT_MAX_COUNT) {
      return this.fail(
        "BAD_ARGUMENT",
        `Craft count must be an integer between ${CRAFT_MIN_COUNT} and ${CRAFT_MAX_COUNT} (got ${String(count)}).`,
      );
    }
    const recipe = RECIPES[recipeName];
    const inv = this.actorInventory(a);

    const missing: string[] = [];
    for (const [item, perCraft] of Object.entries(recipe.inputs)) {
      const need = perCraft * count;
      const have = inv[item] ?? 0;
      if (have < need) missing.push(`${item} x${need} needed (have ${have})`);
    }
    if (missing.length > 0) {
      return this.fail(
        "NO_ITEM",
        `Not enough materials for ${recipeName} x${count}: ${missing.join(", ")}.`,
      );
    }

    const before: Inventory = { ...inv };
    for (const [item, perCraft] of Object.entries(recipe.inputs)) {
      inventoryAdd(inv, item, -(perCraft * count));
    }
    inventoryAdd(inv, recipe.output.item, recipe.output.count * count);

    const inventoryDelta: Record<string, number> = {};
    const keys = new Set<string>([...Object.keys(before), ...Object.keys(inv)]);
    for (const key of keys) {
      const delta = (inv[key] ?? 0) - (before[key] ?? 0);
      if (delta !== 0) inventoryDelta[key] = delta;
    }

    const actorId = this.actorId(a);
    const deltas: Delta[] = [{ kind: "inventory", actor: actorId, items: { ...inv } }];
    const event: SimEvent = {
      kind: "craft",
      payload: { recipe: recipeName, count, inventory_delta: { ...inventoryDelta } },
    };
    return {
      result: makeOk(1, {
        recipe: recipeName,
        count,
        inventory_delta: inventoryDelta,
      }),
      deltas,
      event,
    };
  }

  // -------------------------------------------------------------------------
  // say
  // -------------------------------------------------------------------------

  private applySay(_a: AnyActor, text: string): HandlerOutcome {
    if (typeof text !== "string") {
      return this.fail("BAD_ARGUMENT", "Message must be a string.");
    }
    const trimmed = text.trim();
    if (trimmed.length < 1) {
      return this.fail("BAD_ARGUMENT", "Message cannot be empty.");
    }
    if (trimmed.length > SAY_MAX_LEN) {
      return this.fail(
        "BAD_ARGUMENT",
        `Message is too long (${trimmed.length} chars); max is ${SAY_MAX_LEN}.`,
      );
    }
    const event: SimEvent = { kind: "say", payload: { text: trimmed } };
    return { result: makeOk(1, { sent: true }), deltas: [], event };
  }
}
