import { describe, it, expect } from "vitest";
import {
  AIR,
  BEDROCK,
  COAL_ORE,
  GRASS,
  IRON_ORE,
  LEAVES,
  PLANKS,
  STONE,
  type Facing,
  type Inventory,
  type PlayerInfo,
  type RobotInfo,
  type SaveData,
  type SimErrorCode,
  type ToolResult,
} from "shared";
import { WorldSim } from "../src/world/world.ts";
import type { PlayerStateReport } from "../src/contracts.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Size = { x: number; y: number; z: number };
const SIZE: Size = { x: 16, y: 16, z: 16 };

interface EditHelpers {
  set(x: number, y: number, z: number, id: number): void;
  get(x: number, y: number, z: number): number;
}

interface FlatOpts {
  robots?: RobotInfo[];
  player?: Partial<PlayerInfo>;
  edit?: (h: EditHelpers) => void;
}

function makeRobot(
  id: string,
  name: string,
  x: number,
  y: number,
  z: number,
  facing: Facing = "east",
  inventory: Inventory = {},
): RobotInfo {
  return { id, name, color: "#ffffff", x, y, z, facing, inventory };
}

function makeBuildSave(opts: FlatOpts = {}): SaveData {
  const size = { ...SIZE };
  const groundY = 4;
  const blocks = new Uint8Array(size.x * size.y * size.z);
  const get = (x: number, y: number, z: number): number => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return AIR;
    return blocks[x + size.x * (z + size.z * y)];
  };
  const set = (x: number, y: number, z: number, id: number): void => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return;
    blocks[x + size.x * (z + size.z * y)] = id;
  };
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      set(x, 0, z, BEDROCK);
      for (let y = 1; y < groundY; y++) set(x, y, z, STONE);
      set(x, groundY, z, GRASS);
    }
  }
  opts.edit?.({ set, get });
  const basePlayer: PlayerInfo = {
    name: "Alex",
    x: 8.5,
    y: 5,
    z: 8.5,
    yaw: 0,
    pitch: 0,
    inventory: {},
  };
  const player: PlayerInfo = {
    ...basePlayer,
    ...opts.player,
    inventory: { ...(opts.player?.inventory ?? {}) },
  };
  const robots = opts.robots ?? [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", {})];
  return { seed: 0, size, rev: 0, blocks, robots, player };
}

function makeBuildWorld(opts: FlatOpts = {}): WorldSim {
  return WorldSim.fromSave(makeBuildSave(opts));
}

function expectOk(r: ToolResult): asserts r is { ok: true; cost: 0 | 1; data: Record<string, unknown> } {
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
}

function expectErr(r: ToolResult, code: SimErrorCode): { code: SimErrorCode; message: string } {
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected an error result, got ok");
  expect(r.error.code).toBe(code);
  return r.error;
}

const ROBOT1 = { kind: "robot", id: "robot_1" } as const;
const PLAYER = { kind: "player", id: "player" } as const;

/** Test clock base passed via the optional nowMs argument. */
const T0 = 1_000_000;

function report(w: WorldSim, overrides: Partial<PlayerStateReport> = {}): PlayerStateReport {
  const p = w.getPlayer();
  return { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, ...overrides };
}

/** Accepts the current player state at T0, establishing the baseline timestamp. */
function baseline(w: WorldSim): boolean {
  return w.updatePlayerState(report(w), T0);
}

function freshWorld(opts: FlatOpts = {}): WorldSim {
  const w = makeBuildWorld(opts);
  expect(baseline(w)).toBe(true);
  return w;
}

// ---------------------------------------------------------------------------
// player_state validation
// ---------------------------------------------------------------------------

describe("updatePlayerState validation", () => {
  it("accepts valid reports and stores x, y, z, yaw and pitch", () => {
    const w = makeBuildWorld();
    expect(baseline(w)).toBe(true);
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
    expect(w.updatePlayerState({ x: 8.6, y: 5, z: 8.5, yaw: 0.5, pitch: -0.2 }, T0 + 1000)).toBe(true);
    expect(w.getPlayer()).toMatchObject({ x: 8.6, y: 5, z: 8.5, yaw: 0.5, pitch: -0.2, name: "Alex" });
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("rejects non-finite values without changing state", () => {
    for (const key of ["x", "y", "z", "yaw", "pitch"] as const) {
      for (const value of [NaN, Infinity, -Infinity]) {
        const w = makeBuildWorld();
        expect(baseline(w)).toBe(true);
        const before = w.getPlayer();
        const bad = { ...report(w), [key]: value };
        expect(w.updatePlayerState(bad, T0 + 100_000)).toBe(false);
        expect(w.getPlayer()).toEqual(before);
      }
    }
  });

  it("rejects a big jump on the very first report (dt clamps to 0.03)", () => {
    const w = makeBuildWorld();
    const before = w.getPlayer();
    expect(w.updatePlayerState({ x: 10.5, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0)).toBe(false);
    expect(w.getPlayer()).toEqual(before);
  });

  it("enforces world bounds (0 <= x < SX, 0 <= z < SZ, -4 <= y <= SY+8)", () => {
    const rejectCases: Array<Partial<PlayerStateReport>> = [
      { x: -0.01 },
      { x: 16 },
      { z: -0.01 },
      { z: 16 },
      { y: -4.01 },
      { y: 24.01 },
    ];
    for (const tc of rejectCases) {
      const w = makeBuildWorld();
      expect(baseline(w)).toBe(true);
      const before = w.getPlayer();
      expect(w.updatePlayerState({ ...report(w), ...tc }, T0 + 100_000)).toBe(false);
      expect(w.getPlayer()).toEqual(before);
    }

    const acceptCases: Array<Partial<PlayerStateReport>> = [
      { x: 0, y: 5, z: 8.5 },
      { x: 15.99, y: 5, z: 8.5 },
      { x: 8.5, y: 5, z: 0 },
      { x: 8.5, y: 5, z: 15.99 },
      { x: 8.5, y: -4, z: 8.5 },
      { x: 8.5, y: 24, z: 8.5 },
    ];
    for (const tc of acceptCases) {
      const w = makeBuildWorld();
      expect(baseline(w)).toBe(true);
      expect(w.updatePlayerState({ ...report(w), ...tc }, T0 + 100_000)).toBe(true);
    }
  });

  it("rejects positions whose AABB overlaps a solid block, respecting the 0.001 inset", () => {
    const wallEdits: FlatOpts = {
      edit: ({ set }) => {
        set(10, 5, 8, STONE);
        set(10, 6, 8, STONE);
      },
    };
    const standEdits: FlatOpts = {
      edit: ({ set }) => set(9, 5, 8, STONE), // 1-high block to stand on
    };

    // Inside the ground block at the spawn column.
    let w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 4.0, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(false);
    expect(w.getPlayer().y).toBe(5);

    // Overlapping the wall at x=10.
    w = freshWorld(wallEdits);
    expect(w.updatePlayerState({ x: 10.1, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(false);
    // AABB maxX = 9.70 + 0.3 - 0.001 = 9.999 -> just clear of the wall at x=10.
    expect(w.updatePlayerState({ x: 9.7, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(true);
    // Fresh world: AABB maxX = 9.71 + 0.299 = 10.009 -> overlaps the wall.
    const w2 = freshWorld(wallEdits);
    expect(w2.updatePlayerState({ x: 9.71, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(false);

    // Standing exactly on top of the block at (9,5,8): y=6 is fine, y=5.99 sinks into it.
    const w3 = freshWorld(standEdits);
    expect(w3.updatePlayerState({ x: 9.0, y: 6.0, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(true);
    expect(w3.updatePlayerState({ x: 9.0, y: 5.99, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_001)).toBe(false);
    expect(w3.getPlayer()).toMatchObject({ x: 9.0, y: 6.0 });
    // Rejected reports keep the accepted state and timestamp usable.
    expect(w3.updatePlayerState({ x: 9.0, y: 6.0, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_002)).toBe(true);
  });

  it("clamps horizontal displacement to MAX_PLAYER_SPEED * dt + PLAYER_STATE_SLACK", () => {
    // dt = 0.05s -> allowance 6.4 * 0.05 + 0.75 = 1.07
    let w = freshWorld();
    expect(w.updatePlayerState({ x: 9.5, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 50)).toBe(true); // 1.0 <= 1.07
    expect(w.getPlayer().x).toBe(9.5);
    expect(w.updatePlayerState({ x: 10.6, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100)).toBe(false); // 1.1 > 1.07
    expect(w.getPlayer().x).toBe(9.5);

    // Just inside / just outside the allowance (1.07).
    w = freshWorld();
    expect(w.updatePlayerState({ x: 9.569, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 50)).toBe(true); // 1.069
    w = freshWorld();
    expect(w.updatePlayerState({ x: 9.571, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 50)).toBe(false); // 1.071

    // dt is clamped to a minimum of 0.03s -> allowance 0.942 even at zero/negative elapsed time.
    w = freshWorld();
    expect(w.updatePlayerState({ x: 9.45, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0)).toBe(false); // 0.95 > 0.942
    expect(w.updatePlayerState({ x: 9.4, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 - 500)).toBe(true); // 0.9 <= 0.942
    expect(w.getPlayer().x).toBe(9.4);

    // Horizontal displacement is Euclidean (diagonal moves).
    w = freshWorld();
    expect(w.updatePlayerState({ x: 9.3, y: 5, z: 9.3, yaw: 0, pitch: 0 }, T0 + 50)).toBe(false); // hypot(.8,.8)=1.131
    expect(w.updatePlayerState({ x: 9.2, y: 5, z: 9.2, yaw: 0, pitch: 0 }, T0 + 50)).toBe(true); // hypot(.7,.7)=0.99

    // dt is measured from the last ACCEPTED report, and grows with elapsed time.
    w = freshWorld();
    expect(w.updatePlayerState({ x: 10.5, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 50)).toBe(false); // rejected
    expect(w.updatePlayerState({ x: 15.0, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 1000)).toBe(true); // dt=1s -> 6.5 <= 7.15
    expect(w.getPlayer().x).toBe(15.0);
    // 1s allows 7.15 blocks: 7.0 passes, 7.2 is rejected.
    w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 5, z: 15.5, yaw: 0, pitch: 0 }, T0 + 1000)).toBe(true); // 7.0
    expect(w.getPlayer().z).toBe(15.5);
    expect(w.updatePlayerState({ x: 8.5, y: 5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 2000)).toBe(true); // 7.0 back
    w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 5, z: 15.7, yaw: 0, pitch: 0 }, T0 + 1000)).toBe(false); // 7.2 > 7.15
  });

  it("allows falling and jumping within 30 * dt + 1.5 but rejects faster vertical moves", () => {
    // Upward: dt = 0.1 -> allowance 4.5.
    let w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 9.6, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100)).toBe(false); // +4.6
    w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 9.5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100)).toBe(true); // +4.5
    expect(w.getPlayer().y).toBe(9.5);

    // Downward: climb to y=12 first, then drop 4.5 in 0.1s is ok, 4.6 is rejected.
    w = freshWorld();
    expect(w.updatePlayerState({ x: 8.5, y: 12, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_000)).toBe(true);
    expect(w.updatePlayerState({ x: 8.5, y: 7.4, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_100)).toBe(false); // drop 4.6
    expect(w.getPlayer().y).toBe(12);
    expect(w.updatePlayerState({ x: 8.5, y: 7.5, z: 8.5, yaw: 0, pitch: 0 }, T0 + 100_100)).toBe(true); // drop 4.5
    expect(w.getPlayer().y).toBe(7.5);

    // Falling off a ledge into a hole: 3-block drop with dt=0.2 (allowance 7.5), no wall collision.
    const holeWorld = makeBuildWorld({
      edit: ({ set }) => {
        set(9, 2, 8, AIR);
        set(9, 3, 8, AIR);
        set(9, 4, 8, AIR);
      },
    });
    expect(baseline(holeWorld)).toBe(true);
    expect(holeWorld.updatePlayerState({ x: 9.5, y: 2.0, z: 8.5, yaw: 0, pitch: 0 }, T0 + 200)).toBe(true);
    expect(holeWorld.getPlayer()).toMatchObject({ x: 9.5, y: 2.0, z: 8.5 });
    // One more step down would sink into the stone floor at y=1.
    expect(holeWorld.updatePlayerState({ x: 9.5, y: 1.99, z: 8.5, yaw: 0, pitch: 0 }, T0 + 300)).toBe(false);
    expect(holeWorld.getPlayer().y).toBe(2.0);
  });
});

// ---------------------------------------------------------------------------
// Player build rules (mine / place via the player actor)
// ---------------------------------------------------------------------------

describe("player reach, tiers and inventory", () => {
  it("uses 5.0 reach from the player's eye (vs 4.5 from a robot's chest)", () => {
    // Block (10,4,12) is 4.95 blocks from the player's eye but 4.72 from a robot's chest at the same column.
    const playerWorld = makeBuildWorld({ player: { inventory: {} } });
    const okRes = playerWorld.apply(PLAYER, { type: "mine", x: 10, y: 4, z: 12 });
    expectOk(okRes.result);
    expect(okRes.result.data).toEqual({
      block: "grass",
      dropped: { dirt: 1 },
      inventory_delta: { dirt: 1 },
      position: [10, 4, 12],
    });
    expect(playerWorld.getPlayer().inventory).toEqual({ dirt: 1 });
    expect(playerWorld.getBlock(10, 4, 12)).toBe(AIR);
    expect(playerWorld.getPlayer()).toMatchObject({ x: 8.5, y: 5, z: 8.5 }); // no gravity on the sim side

    const farRes = playerWorld.apply(PLAYER, { type: "mine", x: 11, y: 4, z: 12 });
    const farErr = expectErr(farRes.result, "OUT_OF_REACH");
    expect(farErr.message).toBe("Block (11,4,12) is 5.4 blocks away; reach is 5.0.");
    expect(farRes.deltas).toEqual([]);
    expect(farRes.event).toBeNull();

    const robotWorld = makeBuildWorld({
      robots: [makeRobot("robot_1", "Rusty", 8, 5, 8, "east", {})],
      player: { x: 1.5, y: 5, z: 1.5 },
    });
    const robotRes = robotWorld.apply(ROBOT1, { type: "mine", x: 10, y: 4, z: 12 });
    const robotErr = expectErr(robotRes.result, "OUT_OF_REACH");
    expect(robotErr.message).toBe("Block (10,4,12) is 4.7 blocks away; reach is 4.5.");
    expect(robotWorld.getBlock(10, 4, 12)).toBe(GRASS);

    // Player placement reach: 4.61 ok, 5.12 too far.
    const placeWorld = makeBuildWorld({ player: { inventory: { planks: 2 } } });
    const placed = placeWorld.apply(PLAYER, { type: "place", x: 10, y: 5, z: 12, block: "planks" });
    expectOk(placed.result);
    expect(placeWorld.getBlock(10, 5, 12)).toBe(PLANKS);
    const tooFar = placeWorld.apply(PLAYER, { type: "place", x: 11, y: 5, z: 12, block: "planks" });
    const placeErr = expectErr(tooFar.result, "OUT_OF_REACH");
    expect(placeErr.message).toBe("Block (11,5,12) is 5.1 blocks away; reach is 5.0.");
  });

  it("applies tool tiers for the player (mine/break) and drops into the player inventory", () => {
    // Bare hands vs stone -> TOO_HARD.
    const bare = makeBuildWorld({
      player: { inventory: {} },
      edit: ({ set }) => set(8, 3, 8, STONE),
    });
    const hard = expectErr(bare.apply(PLAYER, { type: "mine", x: 8, y: 3, z: 8 }).result, "TOO_HARD");
    expect(hard.message).toContain("needs a wood pickaxe (tier 1)");
    expect(hard.message).toContain("bare hands");
    expect(bare.rev).toBe(0);

    // Wood pickaxe: coal succeeds, iron is too hard.
    const wood = makeBuildWorld({
      player: { inventory: { wood_pickaxe: 1 } },
      edit: ({ set }) => {
        set(8, 3, 8, COAL_ORE);
        set(9, 3, 8, IRON_ORE);
      },
    });
    const coal = wood.apply(PLAYER, { type: "mine", x: 8, y: 3, z: 8 });
    expectOk(coal.result);
    expect(coal.result.cost).toBe(1);
    expect(coal.result.data).toEqual({
      block: "coal_ore",
      dropped: { coal: 1 },
      inventory_delta: { coal: 1 },
      position: [8, 3, 8],
    });
    expect(wood.getPlayer().inventory).toEqual({ wood_pickaxe: 1, coal: 1 });
    expect(coal.deltas).toEqual([
      { kind: "block", x: 8, y: 3, z: 8, id: AIR },
      { kind: "inventory", actor: "player", items: { wood_pickaxe: 1, coal: 1 } },
    ]);
    expect(coal.event).toEqual({
      kind: "mine",
      payload: { block: "coal_ore", position: [8, 3, 8], dropped: { coal: 1 } },
    });
    const ironErr = expectErr(wood.apply(PLAYER, { type: "mine", x: 9, y: 3, z: 8 }).result, "TOO_HARD");
    expect(ironErr.message).toContain("needs a stone pickaxe (tier 2)");
    expect(ironErr.message).toContain("wood_pickaxe");
    expect(wood.getBlock(9, 3, 8)).toBe(IRON_ORE);

    // Stone pickaxe: iron succeeds.
    const stone = makeBuildWorld({
      player: { inventory: { stone_pickaxe: 1 } },
      edit: ({ set }) => set(9, 3, 8, IRON_ORE),
    });
    const iron = stone.apply(PLAYER, { type: "mine", x: 9, y: 3, z: 8 });
    expectOk(iron.result);
    expect(stone.getPlayer().inventory).toEqual({ stone_pickaxe: 1, iron_ore: 1 });

    // Bedrock: UNBREAKABLE in reach, OUT_OF_REACH first when far.
    const bed = makeBuildWorld({
      player: { inventory: { stone_pickaxe: 1 } },
      edit: ({ set }) => {
        set(8, 3, 8, BEDROCK);
        set(14, 3, 14, BEDROCK);
      },
    });
    const unbreak = expectErr(bed.apply(PLAYER, { type: "mine", x: 8, y: 3, z: 8 }).result, "UNBREAKABLE");
    expect(unbreak.message).toContain("unbreakable");
    expect(bed.getBlock(8, 3, 8)).toBe(BEDROCK);
    expectErr(bed.apply(PLAYER, { type: "mine", x: 14, y: 3, z: 14 }).result, "OUT_OF_REACH");
  });

  it("places blocks for the player, consuming inventory and emitting player deltas", () => {
    const w = makeBuildWorld({ player: { inventory: { planks: 2 } } });
    const res = w.apply(PLAYER, { type: "place", x: 9, y: 5, z: 9, block: "planks" });
    expectOk(res.result);
    expect(res.result.cost).toBe(1);
    expect(res.result.data).toEqual({
      placed: "planks",
      position: [9, 5, 9],
      inventory_delta: { planks: -1 },
    });
    expect(w.getBlock(9, 5, 9)).toBe(PLANKS);
    expect(w.getPlayer().inventory).toEqual({ planks: 1 });
    expect(res.deltas).toEqual([
      { kind: "block", x: 9, y: 5, z: 9, id: PLANKS },
      { kind: "inventory", actor: "player", items: { planks: 1 } },
    ]);
    expect(res.event).toEqual({
      kind: "place",
      payload: { placed: "planks", position: [9, 5, 9], inventory_delta: { planks: -1 } },
    });
    expect(w.rev).toBe(1);
    expect(w.drainDeltas()).toEqual(res.deltas);
  });

  it("rejects player placements inside the player AABB, robots, non-air, non-adjacent cells and without items", () => {
    const w = makeBuildWorld({
      robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", {})],
      player: { inventory: { planks: 10 } },
      edit: ({ set }) => {
        set(6, 6, 8, STONE); // adjacency for the robot's head cell (7,6,8)
      },
    });

    const self = expectErr(w.apply(PLAYER, { type: "place", x: 8, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(self.message).toBe("Cell (8,5,8) is occupied: the player is standing there.");

    const robotFeet = expectErr(w.apply(PLAYER, { type: "place", x: 7, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(robotFeet.message).toContain("Rusty");
    expect(robotFeet.message).toContain("robot_1");

    const robotHead = expectErr(w.apply(PLAYER, { type: "place", x: 7, y: 6, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(robotHead.message).toContain("Rusty");

    const blocked = expectErr(w.apply(PLAYER, { type: "place", x: 8, y: 4, z: 8, block: "planks" }).result, "BLOCKED");
    expect(blocked.message).toBe("Cell (8,4,8) is already occupied by grass.");

    const floating = expectErr(w.apply(PLAYER, { type: "place", x: 8, y: 8, z: 8, block: "planks" }).result, "NOT_ADJACENT");
    expect(floating.message).toContain("not adjacent");

    const badBlock = expectErr(w.apply(PLAYER, { type: "place", x: 9, y: 5, z: 9, block: "bedrock" }).result, "BAD_ARGUMENT");
    expect(badBlock.message).toContain("planks");
    expect(badBlock.message).toContain("cannot be placed");

    expectErr(w.apply(PLAYER, { type: "place", x: 16, y: 5, z: 5, block: "planks" }).result, "BAD_ARGUMENT");
    expect(w.getPlayer().inventory).toEqual({ planks: 10 });
    expect(w.rev).toBe(0);
  });

  it("returns NO_ITEM for the player when the inventory is empty", () => {
    const w = makeBuildWorld({ player: { inventory: {} } });
    const err = expectErr(w.apply(PLAYER, { type: "place", x: 9, y: 5, z: 9, block: "planks" }).result, "NO_ITEM");
    expect(err.message).toContain("planks");
    expect(w.getBlock(9, 5, 9)).toBe(AIR);
    expect(w.rev).toBe(0);
  });

  it("makes a robot fall downward (not up into a canopy) when the player breaks its support block", () => {
    const w = makeBuildWorld({
      robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "south", {})],
      player: { inventory: {} },
      edit: ({ set }) => {
        // Leaf canopy well above the robot's column: the robot stands on the ground
        // beneath it (y=5), and the column's roof standing cell would be y=11.
        set(7, 9, 8, LEAVES);
        set(7, 10, 8, LEAVES);
      },
    });
    expect(w.standableY(7, 8)).toBe(5);
    const res = w.apply(PLAYER, { type: "mine", x: 7, y: 4, z: 8 });
    expectOk(res.result);
    expect(w.getBlock(7, 4, 8)).toBe(AIR);
    // Falls to the stone below (y=3 -> y=4), never upward onto the canopy roof (y=11).
    expect(w.getRobot("robot_1")).toMatchObject({ x: 7, y: 4, z: 8, facing: "south" });
    expect(res.deltas).toEqual([
      { kind: "block", x: 7, y: 4, z: 8, id: AIR },
      { kind: "inventory", actor: "player", items: { dirt: 1 } },
      { kind: "robot", id: "robot_1", x: 7, y: 4, z: 8, facing: "south" },
    ]);
    expect(w.getPlayer().inventory).toEqual({ dirt: 1 });
  });
});

// ---------------------------------------------------------------------------
// Shared rules: identical validation for robot and player actors
// ---------------------------------------------------------------------------

describe("shared rules are identical for robot and player actors", () => {
  const COMMON_INV: Inventory = { wood_pickaxe: 1, planks: 4, log: 2, cobblestone: 3 };

  /** Robot at (7,5,8) with the player far away; shared nearby targets are around x=7, z=8. */
  function robotWorld(inv: Inventory = COMMON_INV): WorldSim {
    return makeBuildWorld({
      robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", { ...inv })],
      player: { x: 1.5, y: 5, z: 1.5, inventory: {} },
      edit: ({ set }) => {
        set(6, 7, 8, STONE); // adjacency support for the shared place cell (7,7,8)
        set(7, 3, 8, BEDROCK); // shared unbreakable target
      },
    });
  }

  /** Player at (8.5,5,8.5) with the robot far away; same shared targets around x=7, z=8. */
  function playerWorld(inv: Inventory = COMMON_INV): WorldSim {
    return makeBuildWorld({
      robots: [makeRobot("robot_1", "Rusty", 14, 5, 14, "north", {})],
      player: { x: 8.5, y: 5, z: 8.5, inventory: { ...inv } },
      edit: ({ set }) => {
        set(6, 7, 8, STONE);
        set(7, 3, 8, BEDROCK);
      },
    });
  }

  for (const [label, make, actor] of [
    ["robot", robotWorld, ROBOT1],
    ["player", playerWorld, PLAYER],
  ] as const) {
    describe(`${label} actor`, () => {
      it("rejects mining an air cell with BAD_ARGUMENT", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "mine", x: 7, y: 7, z: 8 }).result, "BAD_ARGUMENT");
        expect(err.message).toBe("There is no block at (7,7,8).");
      });

      it("rejects out-of-bounds coordinates with BAD_ARGUMENT", () => {
        const w = make();
        expectErr(w.apply(actor, { type: "mine", x: -1, y: 5, z: 5 }).result, "BAD_ARGUMENT");
        expectErr(w.apply(actor, { type: "mine", x: 7, y: 16, z: 8 }).result, "BAD_ARGUMENT");
        expectErr(w.apply(actor, { type: "place", x: -1, y: 5, z: 8, block: "planks" }).result, "BAD_ARGUMENT");
        expectErr(w.apply(actor, { type: "place", x: 7, y: 17, z: 8, block: "planks" }).result, "BAD_ARGUMENT");
      });

      it("rejects unplaceable blocks with the same placeable list", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "place", x: 7, y: 7, z: 8, block: "stick" }).result, "BAD_ARGUMENT");
        expect(err.message).toContain("cannot be placed");
        expect(err.message).toContain("planks");
        expect(err.message).toContain("stone");
      });

      it("rejects placing into a non-air cell with BLOCKED", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "place", x: 7, y: 4, z: 8, block: "planks" }).result, "BLOCKED");
        expect(err.message).toBe("Cell (7,4,8) is already occupied by grass.");
      });

      it("rejects placing into a non-adjacent cell with NOT_ADJACENT", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "place", x: 7, y: 7, z: 9, block: "planks" }).result, "NOT_ADJACENT");
        expect(err.message).toContain("not adjacent");
      });

      it("rejects unbreakable bedrock with UNBREAKABLE", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "mine", x: 7, y: 3, z: 8 }).result, "UNBREAKABLE");
        expect(err.message).toBe("Block bedrock at (7,3,8) is unbreakable.");
      });

      it("rejects unknown recipes with the same recipe list", () => {
        const w = make();
        const err = expectErr(w.apply(actor, { type: "craft", recipe: "rocket", count: 1 }).result, "BAD_ARGUMENT");
        expect(err.message).toContain("planks");
        expect(err.message).toContain("stick");
        expect(err.message).toContain("wood_pickaxe");
        expect(err.message).toContain("stone_pickaxe");
      });

      it("trims say text and emits the same say event", () => {
        const w = make();
        const res = w.apply(actor, { type: "say", text: "  shared hello  " });
        expect(res.result).toEqual({ ok: true, cost: 1, data: { sent: true } });
        expect(res.event).toEqual({ kind: "say", payload: { text: "shared hello" } });
        expect(res.deltas).toEqual([]);
      });
    });
  }

  it("gives identical results for shared mine/place/craft operations (only the delta actor differs)", () => {
    // Mine grass at (7,4,8).
    const rw = robotWorld();
    const pw = playerWorld();
    const rMine = rw.apply(ROBOT1, { type: "mine", x: 7, y: 4, z: 8 });
    const pMine = pw.apply(PLAYER, { type: "mine", x: 7, y: 4, z: 8 });
    expectOk(rMine.result);
    expectOk(pMine.result);
    expect(rMine.result).toEqual(pMine.result);
    expect(rMine.event).toEqual(pMine.event);
    expect(rw.getBlock(7, 4, 8)).toBe(AIR);
    expect(pw.getBlock(7, 4, 8)).toBe(AIR);
    expect(rw.getRobot("robot_1")?.inventory).toEqual({ ...COMMON_INV, dirt: 1 });
    expect(pw.getPlayer().inventory).toEqual({ ...COMMON_INV, dirt: 1 });
    expect(rMine.deltas[0]).toEqual(pMine.deltas[0]);
    expect(rMine.deltas.filter((d) => d.kind === "inventory")).toEqual([
      { kind: "inventory", actor: "robot_1", items: { ...COMMON_INV, dirt: 1 } },
    ]);
    expect(pMine.deltas.filter((d) => d.kind === "inventory")).toEqual([
      { kind: "inventory", actor: "player", items: { ...COMMON_INV, dirt: 1 } },
    ]);
    // The robot was standing on the mined grass and fell; the player does not fall in the sim.
    expect(rMine.deltas.some((d) => d.kind === "robot")).toBe(true);
    expect(pMine.deltas.some((d) => d.kind === "robot")).toBe(false);

    // Place planks at (7,7,8).
    const rw2 = robotWorld();
    const pw2 = playerWorld();
    const rPlace = rw2.apply(ROBOT1, { type: "place", x: 7, y: 7, z: 8, block: "planks" });
    const pPlace = pw2.apply(PLAYER, { type: "place", x: 7, y: 7, z: 8, block: "planks" });
    expectOk(rPlace.result);
    expectOk(pPlace.result);
    expect(rPlace.result).toEqual(pPlace.result);
    expect(rPlace.result.data).toEqual({
      placed: "planks",
      position: [7, 7, 8],
      inventory_delta: { planks: -1 },
    });
    expect(rPlace.event).toEqual(pPlace.event);
    expect(rw2.getBlock(7, 7, 8)).toBe(PLANKS);
    expect(pw2.getBlock(7, 7, 8)).toBe(PLANKS);
    expect(rPlace.deltas).toEqual([
      { kind: "block", x: 7, y: 7, z: 8, id: PLANKS },
      { kind: "inventory", actor: "robot_1", items: { ...COMMON_INV, planks: 3 } },
    ]);
    expect(pPlace.deltas).toEqual([
      { kind: "block", x: 7, y: 7, z: 8, id: PLANKS },
      { kind: "inventory", actor: "player", items: { ...COMMON_INV, planks: 3 } },
    ]);

    // Craft planks x1.
    const rw3 = robotWorld();
    const pw3 = playerWorld();
    const rCraft = rw3.apply(ROBOT1, { type: "craft", recipe: "planks", count: 1 });
    const pCraft = pw3.apply(PLAYER, { type: "craft", recipe: "planks", count: 1 });
    expectOk(rCraft.result);
    expectOk(pCraft.result);
    expect(rCraft.result).toEqual(pCraft.result);
    expect(rCraft.result.data).toEqual({
      recipe: "planks",
      count: 1,
      inventory_delta: { log: -1, planks: 4 },
    });
    expect(rCraft.event).toEqual(pCraft.event);
    expect(rw3.getRobot("robot_1")?.inventory).toEqual({ ...COMMON_INV, log: 1, planks: 8 });
    expect(pw3.getPlayer().inventory).toEqual({ ...COMMON_INV, log: 1, planks: 8 });
  });

  it("gives identical TOO_HARD messages for bare hands on stone", () => {
    // Stone at (7,4,8) is reachable by both actors (robot chest 1.5, player eye 2.34).
    const makeStone = (player: boolean) =>
      makeBuildWorld({
        robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", {})],
        player: player ? { x: 8.5, y: 5, z: 8.5, inventory: {} } : { x: 1.5, y: 5, z: 1.5, inventory: {} },
        edit: ({ set }) => set(7, 4, 8, STONE),
      });
    const rw2 = makeStone(false);
    const pw2 = makeStone(true);
    const rErr = expectErr(rw2.apply(ROBOT1, { type: "mine", x: 7, y: 4, z: 8 }).result, "TOO_HARD");
    const pErr = expectErr(pw2.apply(PLAYER, { type: "mine", x: 7, y: 4, z: 8 }).result, "TOO_HARD");
    expect(rErr).toEqual(pErr);
    expect(rErr.message).toBe(
      "Cannot break stone at (7,4,8): needs a wood pickaxe (tier 1); your tool is tier 0 (bare hands).",
    );
  });

  it("rejects robot cells and the player AABB identically for both actors, naming the occupant", () => {
    const makeDuel = () =>
      makeBuildWorld({
        robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", { planks: 4 })],
        player: { x: 8.5, y: 5, z: 8.5, inventory: { planks: 4 } },
        edit: ({ set }) => {
          set(6, 6, 8, STONE); // adjacency for the robot head cell (7,6,8)
        },
      });

    // Target = robot_1's head cell (7,6,8).
    const rw = makeDuel();
    const pw = makeDuel();
    const rRobot = expectErr(rw.apply(ROBOT1, { type: "place", x: 7, y: 6, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    const pRobot = expectErr(pw.apply(PLAYER, { type: "place", x: 7, y: 6, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(rRobot).toEqual(pRobot);
    expect(rRobot.message).toContain("Rusty");
    expect(rRobot.message).toContain("robot_1");

    // Target = a cell overlapping the player's AABB at (8,5,8).
    const rw2 = makeDuel();
    const pw2 = makeDuel();
    const rPlayer = expectErr(rw2.apply(ROBOT1, { type: "place", x: 8, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    const pPlayer = expectErr(pw2.apply(PLAYER, { type: "place", x: 8, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(rPlayer).toEqual(pPlayer);
    expect(rPlayer.message).toBe("Cell (8,5,8) is occupied: the player is standing there.");
    expect(rw2.rev).toBe(0);
    expect(pw2.rev).toBe(0);
  });
});
