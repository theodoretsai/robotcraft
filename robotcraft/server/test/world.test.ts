import { describe, it, expect, beforeAll } from "vitest";
import {
  AIR,
  BEDROCK,
  COAL_ORE,
  DIRT,
  GRASS,
  IRON_ORE,
  LEAVES,
  LOG,
  PLANKS,
  SAND,
  STONE,
  BLOCKS,
  BLOCK_COUNT,
  DEFAULT_SEED,
  MOVE_MAX_STEPS,
  PLAYER_NAME,
  ROBOT_DEFS,
  SAY_MAX_LEN,
  STARTER_INVENTORY,
  WORLD_SIZE,
} from "shared";
import type { Delta, Facing, Inventory, PlayerInfo, RobotInfo, SaveData, SimErrorCode, ToolResult } from "shared";
import { WorldSim } from "../src/world/world.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Size = { x: number; y: number; z: number };
const SIZE: Size = { x: 16, y: 16, z: 16 };

interface EditHelpers {
  size: Size;
  set(x: number, y: number, z: number, id: number): void;
  get(x: number, y: number, z: number): number;
  fill(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, id: number): void;
}

interface FlatWorldOpts {
  size?: Size;
  groundY?: number;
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
  facing: Facing = "north",
  inventory: Inventory = {},
): RobotInfo {
  return { id, name, color: "#ffffff", x, y, z, facing, inventory };
}

function makeFlatSave(opts: FlatWorldOpts = {}): SaveData {
  const size = opts.size ?? { ...SIZE };
  const groundY = opts.groundY ?? 4;
  const blocks = new Uint8Array(size.x * size.y * size.z);
  const get = (x: number, y: number, z: number): number => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return AIR;
    return blocks[x + size.x * (z + size.z * y)];
  };
  const set = (x: number, y: number, z: number, id: number): void => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return;
    blocks[x + size.x * (z + size.z * y)] = id;
  };
  const fill = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, id: number): void => {
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) set(x, y, z, id);
      }
    }
  };
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      set(x, 0, z, BEDROCK);
      for (let y = 1; y < groundY; y++) set(x, y, z, STONE);
      set(x, groundY, z, GRASS);
    }
  }
  opts.edit?.({ size, set, get, fill });

  const basePlayer: PlayerInfo = {
    name: "Alex",
    x: 8.5,
    y: groundY + 1,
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
  const robots = opts.robots ?? [makeRobot("robot_1", "Rusty", 5, groundY + 1, 5, "east")];
  return { seed: 0, size, rev: 0, blocks, robots, player };
}

function makeFlatWorld(opts: FlatWorldOpts = {}): WorldSim {
  return WorldSim.fromSave(makeFlatSave(opts));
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

function countBlock(save: SaveData, id: number): number {
  let n = 0;
  for (let i = 0; i < save.blocks.length; i++) if (save.blocks[i] === id) n++;
  return n;
}

const ROBOT1 = { kind: "robot", id: "robot_1" } as const;
const ROBOT2 = { kind: "robot", id: "robot_2" } as const;
const PLAYER = { kind: "player", id: "player" } as const;

// ---------------------------------------------------------------------------
// Terrain generation (createNew)
// ---------------------------------------------------------------------------

describe("WorldSim.createNew terrain", () => {
  let world: WorldSim;
  let save: SaveData;

  beforeAll(() => {
    world = WorldSim.createNew(DEFAULT_SEED);
    save = world.serialize();
  });

  it("is deterministic for a seed and differs between seeds", () => {
    const a = WorldSim.createNew(DEFAULT_SEED).serialize();
    const b = WorldSim.createNew(DEFAULT_SEED).serialize();
    expect(Buffer.compare(Buffer.from(a.blocks), Buffer.from(b.blocks))).toBe(0);
    expect(a.robots).toEqual(b.robots);
    expect(a.player).toEqual(b.player);
    const c = WorldSim.createNew(DEFAULT_SEED + 1).serialize();
    expect(Buffer.compare(Buffer.from(a.blocks), Buffer.from(c.blocks))).not.toBe(0);
  });

  it("uses the default 128x48x128 size and starts at rev 0", () => {
    expect(save.size).toEqual({ x: WORLD_SIZE.x, y: WORLD_SIZE.y, z: WORLD_SIZE.z });
    expect(save.blocks.length).toBe(WORLD_SIZE.x * WORLD_SIZE.y * WORLD_SIZE.z);
    expect(save.rev).toBe(0);
    expect(world.rev).toBe(0);
  });

  it("places the player on a flat grassy spawn with starter inventory", () => {
    const p = world.getPlayer();
    const px = Math.floor(p.x);
    const pz = Math.floor(p.z);
    const py = Math.floor(p.y);
    expect(p.name).toBe(PLAYER_NAME);
    expect(p.x).toBe(px + 0.5);
    expect(p.z).toBe(pz + 0.5);
    expect(p.y).toBe(py);
    expect(p.yaw).toBe(0);
    expect(p.pitch).toBe(0);
    expect(p.inventory).toEqual(STARTER_INVENTORY);
    // Standing on grass, feet + head cells clear.
    expect(world.getBlock(px, py - 1, pz)).toBe(GRASS);
    expect(world.getBlock(px, py, pz)).toBe(AIR);
    expect(world.getBlock(px, py + 1, pz)).toBe(AIR);

    // 7x7 footprint height spread <= 1.
    let minH = Infinity;
    let maxH = -Infinity;
    for (let dz = -3; dz <= 3; dz++) {
      for (let dx = -3; dx <= 3; dx++) {
        let top = -1;
        for (let y = save.size.y - 1; y >= 0; y--) {
          if (world.getBlock(px + dx, y, pz + dz) !== AIR) {
            top = y;
            break;
          }
        }
        expect(top).toBeGreaterThan(0);
        minH = Math.min(minH, top);
        maxH = Math.max(maxH, top);
      }
    }
    expect(maxH - minH).toBeLessThanOrEqual(1);
  });

  it("spawns robots next to the player on valid standing cells, facing the player", () => {
    const p = world.getPlayer();
    const px = Math.floor(p.x);
    const pz = Math.floor(p.z);
    const robots = world.getRobots();
    expect(robots.map((r) => r.id)).toEqual(ROBOT_DEFS.map((d) => d.id));
    const expectedOffsets: Array<[number, number]> = [
      [2, 0],
      [-2, 0],
      [0, 2],
    ];
    const seen = new Set<string>();
    robots.forEach((r, i) => {
      const def = ROBOT_DEFS[i];
      expect(r.name).toBe(def.name);
      expect(r.color).toBe(def.color);
      expect(r.inventory).toEqual({});
      // Valid standing cell: feet + head air, block below solid, and it is the column's
      // lowest standable cell (the new standing-cell rule).
      expect(world.getBlock(r.x, r.y, r.z)).toBe(AIR);
      expect(world.getBlock(r.x, r.y + 1, r.z)).toBe(AIR);
      expect(BLOCKS[world.getBlock(r.x, r.y - 1, r.z)].solid).toBe(true);
      expect(world.standableY(r.x, r.z)).toBe(r.y);
      // Distinct columns, nearest offsets relative to the player column.
      expect(seen.has(`${r.x},${r.z}`)).toBe(false);
      seen.add(`${r.x},${r.z}`);
      expect([r.x - px, r.z - pz]).toEqual(expectedOffsets[i]);
      // Facing points toward the player's column along the dominant axis.
      const dx = px - r.x;
      const dz = pz - r.z;
      const expectedFacing: Facing =
        Math.abs(dx) >= Math.abs(dz) ? (dx >= 0 ? "east" : "west") : dz >= 0 ? "south" : "north";
      expect(r.facing).toBe(expectedFacing);
      // Not standing inside the player's AABB column.
      expect(r.x !== px || r.z !== pz).toBe(true);
    });
  });

  it("generates ~40 trees on grass, spaced apart and away from spawn", () => {
    const sx = save.size.x;
    const sz = save.size.z;
    const sy = save.size.y;
    const at = (x: number, y: number, z: number): number => save.blocks[x + sx * (z + sz * y)];
    const logsByCol = new Map<string, number[]>();
    const leafCols = new Set<string>();
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const id = at(x, y, z);
          if (id === LOG) {
            const key = `${x},${z}`;
            const list = logsByCol.get(key);
            if (list) list.push(y);
            else logsByCol.set(key, [y]);
          } else if (id === LEAVES) {
            leafCols.add(`${x},${z}`);
          }
        }
      }
    }
    const treeCols = [...logsByCol.entries()];
    expect(treeCols.length).toBeGreaterThanOrEqual(35);
    expect(treeCols.length).toBeLessThanOrEqual(45);
    expect(leafCols.size).toBeGreaterThan(0);

    const p = world.getPlayer();
    const px = Math.floor(p.x);
    const pz = Math.floor(p.z);
    const cols = treeCols.map(([key]) => key.split(",").map(Number) as [number, number]);

    for (const [key, ys] of treeCols) {
      const [x, z] = key.split(",").map(Number) as [number, number];
      ys.sort((a, b) => a - b);
      expect(ys.length === 4 || ys.length === 5).toBe(true);
      for (let i = 1; i < ys.length; i++) expect(ys[i]).toBe(ys[i - 1] + 1);
      expect(at(x, ys[0] - 1, z)).toBe(GRASS);
      // At least 5 columns away from spawn (Chebyshev).
      expect(Math.max(Math.abs(x - px), Math.abs(z - pz))).toBeGreaterThanOrEqual(5);
    }
    // Pairwise spacing >= 5 columns.
    for (let i = 0; i < cols.length; i++) {
      for (let j = i + 1; j < cols.length; j++) {
        const d = Math.max(Math.abs(cols[i][0] - cols[j][0]), Math.abs(cols[i][1] - cols[j][1]));
        expect(d).toBeGreaterThanOrEqual(5);
      }
    }
  });

  it("generates coal and iron ore veins within their depth limits", () => {
    const sx = save.size.x;
    const sy = save.size.y;
    const sz = save.size.z;
    let coal = 0;
    let iron = 0;
    let badCoal = 0;
    let badIron = 0;
    for (let y = 1; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const id = save.blocks[x + sx * (z + sz * y)];
          if (id === COAL_ORE) {
            coal++;
            if (y > 12) badCoal++;
          } else if (id === IRON_ORE) {
            iron++;
            if (y > 8) badIron++;
          }
        }
      }
    }
    expect(coal).toBe(240);
    expect(iron).toBe(110);
    expect(badCoal).toBe(0);
    expect(badIron).toBe(0);
  });

  it("fills terrain layers correctly and keeps block ids and bounds sane", () => {
    const sx = save.size.x;
    const sy = save.size.y;
    const sz = save.size.z;
    const at = (x: number, y: number, z: number): number => save.blocks[x + sx * (z + sz * y)];
    let badId = 0;
    let badBedrock = 0;
    let badHeight = 0;
    let badSurface = 0;
    let checkedColumns = 0;
    let grassCount = 0;
    let sandCount = 0;
    let minTop = Infinity;
    let maxTop = -Infinity;

    for (let i = 0; i < save.blocks.length; i++) {
      if (save.blocks[i] >= BLOCK_COUNT) badId++;
    }
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        if (at(x, 0, z) !== BEDROCK) badBedrock++;
        // Skip columns covered by tree blocks when measuring terrain heights.
        let hasTreeBlock = false;
        for (let y = 1; y < sy; y++) {
          const id = at(x, y, z);
          if (id === LOG || id === LEAVES) {
            hasTreeBlock = true;
            break;
          }
        }
        if (hasTreeBlock) continue;
        checkedColumns++;
        let top = -1;
        for (let y = sy - 1; y >= 0; y--) {
          if (at(x, y, z) !== AIR) {
            top = y;
            break;
          }
        }
        if (top < 8 || top > 22) badHeight++;
        else {
          minTop = Math.min(minTop, top);
          maxTop = Math.max(maxTop, top);
        }
        const surface = at(x, top, z);
        if (top <= 10) {
          if (surface !== SAND) badSurface++;
          else sandCount++;
        } else {
          if (surface !== GRASS) badSurface++;
          else grassCount++;
        }
        // Stone (or an ore that replaced stone) below dirt below the surface.
        if (top >= 3) {
          if (at(x, top - 1, z) !== DIRT || at(x, top - 2, z) !== DIRT) badSurface++;
          const under = at(x, top - 3, z);
          if (under !== STONE && under !== COAL_ORE && under !== IRON_ORE) badSurface++;
        }
      }
    }
    expect(badId).toBe(0);
    expect(badBedrock).toBe(0);
    expect(badHeight).toBe(0);
    expect(badSurface).toBe(0);
    expect(checkedColumns).toBeGreaterThan(15000);
    expect(minTop).toBeGreaterThanOrEqual(8);
    expect(maxTop).toBeLessThanOrEqual(22);
    expect(grassCount).toBeGreaterThan(1000);
    expect(sandCount).toBeGreaterThan(0);
  });

  it("supports custom robotDefs", () => {
    const w = WorldSim.createNew(7, [{ id: "solo", name: "Solo", color: "#123456" }]);
    const robots = w.getRobots();
    expect(robots).toHaveLength(1);
    expect(robots[0].id).toBe("solo");
    expect(robots[0].name).toBe("Solo");
  });

  it("makes generated tree trunks unreachable while canopy ground columns stay reachable", () => {
    const w = WorldSim.createNew(DEFAULT_SEED);
    const robot = w.getRobot("robot_1")!;
    const terrain = w.serialize();
    const { x: sx, y: sy, z: sz } = terrain.size;
    const at = (x: number, y: number, z: number): number => terrain.blocks[x + sx * (z + sz * y)];

    // Tree trunk columns: a log directly above a grass block.
    const trunks: Array<{ x: number; z: number; baseY: number }> = [];
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        for (let y = 1; y < sy; y++) {
          if (at(x, y, z) === LOG && at(x, y - 1, z) === GRASS) {
            trunks.push({ x, z, baseY: y });
            break;
          }
        }
      }
    }
    expect(trunks.length).toBeGreaterThan(0);
    let trunk = trunks[0];
    let best = Infinity;
    for (const t of trunks) {
      const d = (t.x - robot.x) ** 2 + (t.z - robot.z) ** 2;
      if (d < best) {
        best = d;
        trunk = t;
      }
    }

    // The trunk column's lowest standing cell is on top of the canopy, far above the ground.
    const trunkStand = w.standableY(trunk.x, trunk.z);
    expect(trunkStand).toBeGreaterThan(trunk.baseY + 2);
    // Targeting the trunk column is UNREACHABLE from the ground.
    expectErr(w.apply(ROBOT1, { type: "move_to", x: trunk.x, z: trunk.z }).result, "UNREACHABLE");

    // At least one 4-neighbor ground column under the canopy is standable at ground level
    // and reachable; the walk stays on ground-level standing cells (not the canopy roof).
    let reached = false;
    for (const [dx, dz] of [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ] as const) {
      const nx = trunk.x + dx;
      const nz = trunk.z + dz;
      if (nx < 0 || nx >= sx || nz < 0 || nz >= sz) continue;
      const stand = w.standableY(nx, nz);
      expect(stand).toBeGreaterThanOrEqual(1);
      expect(stand).toBeLessThan(trunkStand);
      const fresh = WorldSim.createNew(DEFAULT_SEED);
      const res = fresh.apply(ROBOT1, { type: "move_to", x: nx, z: nz });
      if (!res.result.ok) continue;
      reached = true;
      const path = res.result.data.path as [number, number, number][];
      expect(path.length).toBeGreaterThan(0);
      for (const [px, py, pz] of path) {
        expect(py).toBe(fresh.standableY(px, pz));
      }
      const end = fresh.getRobot("robot_1")!;
      expect(fresh.getBlock(end.x, end.y - 1, end.z)).not.toBe(LEAVES);
      break;
    }
    expect(reached).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// move_to
// ---------------------------------------------------------------------------

describe("move_to", () => {
  it("walks along a straight path, costs 1, and emits robot delta + event", () => {
    const w = makeFlatWorld();
    const res = w.apply(ROBOT1, { type: "move_to", x: 8, z: 5 });
    expectOk(res.result);
    expect(res.result.cost).toBe(1);
    expect(res.result.data).toEqual({
      path: [
        [6, 5, 5],
        [7, 5, 5],
        [8, 5, 5],
      ],
      moved_to: [8, 5, 5],
      arrived: true,
      steps_left: 0,
    });
    expect(w.getRobot("robot_1")).toMatchObject({ x: 8, y: 5, z: 5, facing: "east" });
    expect(res.event).toEqual({
      kind: "move_to",
      payload: {
        moved_to: [8, 5, 5],
        arrived: true,
        steps_left: 0,
        path: [
          [6, 5, 5],
          [7, 5, 5],
          [8, 5, 5],
        ],
      },
    });
    expect(res.deltas).toEqual([
      {
        kind: "robot",
        id: "robot_1",
        x: 8,
        y: 5,
        z: 5,
        facing: "east",
        path: [
          [6, 5, 5],
          [7, 5, 5],
          [8, 5, 5],
        ],
      },
    ]);
    expect(w.rev).toBe(1);
    expect(w.drainDeltas()).toEqual(res.deltas);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("moves north and updates facing", () => {
    const w = makeFlatWorld();
    const res = w.apply(ROBOT1, { type: "move_to", x: 5, z: 2 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      path: [
        [5, 5, 4],
        [5, 5, 3],
        [5, 5, 2],
      ],
      moved_to: [5, 5, 2],
      arrived: true,
      steps_left: 0,
    });
    expect(w.getRobot("robot_1")?.facing).toBe("north");
  });

  it("takes at most MOVE_MAX_STEPS (8) steps and reports steps_left", () => {
    expect(MOVE_MAX_STEPS).toBe(8);
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 1, 5, 5, "east")],
    });
    const first = w.apply(ROBOT1, { type: "move_to", x: 14, z: 5 });
    expectOk(first.result);
    const d1 = first.result.data;
    expect((d1.path as unknown[]).length).toBe(8);
    expect(d1.path).toEqual([
      [2, 5, 5],
      [3, 5, 5],
      [4, 5, 5],
      [5, 5, 5],
      [6, 5, 5],
      [7, 5, 5],
      [8, 5, 5],
      [9, 5, 5],
    ]);
    expect(d1.moved_to).toEqual([9, 5, 5]);
    expect(d1.arrived).toBe(false);
    expect(d1.steps_left).toBe(5);
    expect(w.getRobot("robot_1")).toMatchObject({ x: 9, y: 5, z: 5, facing: "east" });

    const second = w.apply(ROBOT1, { type: "move_to", x: 14, z: 5 });
    expectOk(second.result);
    const d2 = second.result.data;
    expect((d2.path as unknown[]).length).toBe(5);
    expect(d2.moved_to).toEqual([14, 5, 5]);
    expect(d2.arrived).toBe(true);
    expect(d2.steps_left).toBe(0);
    expect(w.getRobot("robot_1")).toMatchObject({ x: 14, y: 5, z: 5 });
  });

  it("is a free no-op when already on the target column", () => {
    const w = makeFlatWorld();
    const res = w.apply(ROBOT1, { type: "move_to", x: 5, z: 5 });
    expectOk(res.result);
    expect(res.result.cost).toBe(0);
    expect(res.result.data).toEqual({
      path: [],
      moved_to: [5, 5, 5],
      arrived: true,
      steps_left: 0,
    });
    expect(res.deltas).toEqual([]);
    expect(res.event).toBeNull();
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("steps up at most one block and allows drops", () => {
    const w = makeFlatWorld({
      edit: ({ set }) => {
        set(6, 5, 5, DIRT); // column (6,5) top = 5 -> standing y = 6 (step up 1)
      },
    });
    const res = w.apply(ROBOT1, { type: "move_to", x: 7, z: 5 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      path: [
        [6, 6, 5],
        [7, 5, 5],
      ],
      moved_to: [7, 5, 5],
      arrived: true,
      steps_left: 0,
    });
    expect(w.getRobot("robot_1")).toMatchObject({ x: 7, y: 5, z: 5, facing: "east" });
  });

  it("rejects occupied target columns, the player's column and columns without solid ground", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east"), makeRobot("robot_2", "Bolt", 12, 5, 12, "north")],
      edit: ({ set }) => {
        // Wipe column (14,14) completely so it has no solid block.
        for (let y = 0; y < 16; y++) set(14, y, 14, AIR);
      },
    });
    const occupied = w.apply(ROBOT1, { type: "move_to", x: 12, z: 12 });
    const e1 = expectErr(occupied.result, "UNREACHABLE");
    expect(e1.message).toContain("Bolt");
    expect(occupied.deltas).toEqual([]);
    expect(occupied.event).toBeNull();
    expect(w.getRobot("robot_1")).toMatchObject({ x: 5, y: 5, z: 5 });

    const playerCol = w.apply(ROBOT1, { type: "move_to", x: 8, z: 8 });
    expect(expectErr(playerCol.result, "UNREACHABLE").message).toContain("player");

    const noGround = w.apply(ROBOT1, { type: "move_to", x: 14, z: 14 });
    expectErr(noGround.result, "UNREACHABLE");

    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("rejects unreachable targets (too tall to step up) and out-of-bounds targets", () => {
    const w = makeFlatWorld({
      edit: ({ set }) => {
        // A pillar whose top is 4 blocks above the surrounding ground: cannot be climbed.
        set(14, 5, 14, STONE);
        set(14, 6, 14, STONE);
        set(14, 7, 14, STONE);
        set(14, 8, 14, STONE);
      },
    });
    const res = w.apply(ROBOT1, { type: "move_to", x: 14, z: 14 });
    expectErr(res.result, "UNREACHABLE");
    expect(res.deltas).toEqual([]);
    expect(res.event).toBeNull();
    expect(w.rev).toBe(0);

    expectErr(w.apply(ROBOT1, { type: "move_to", x: 16, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "move_to", x: -1, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "move_to", x: 5, z: 16 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "move_to", x: 5.5, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(PLAYER, { type: "move_to", x: 5, z: 5 }).result, "BAD_ARGUMENT");
  });

  it("avoids obstacle columns and is deterministic", () => {
    const opts: FlatWorldOpts = {
      edit: ({ fill }) => {
        // 2-high wall across x=7 for z=3..5; robot must detour around it (7 steps).
        fill(7, 5, 3, 7, 6, 5, STONE);
      },
    };
    const w1 = makeFlatWorld(opts);
    const w2 = makeFlatWorld(opts);
    const r1 = w1.apply(ROBOT1, { type: "move_to", x: 10, z: 5 });
    const r2 = w2.apply(ROBOT1, { type: "move_to", x: 10, z: 5 });
    expectOk(r1.result);
    expectOk(r2.result);
    expect(r1.result.data).toEqual(r2.result.data);
    const path = r1.result.data.path as [number, number, number][];
    expect(path.length).toBe(7);
    for (const [x, y, z] of path) {
      expect(x === 7 && z >= 3 && z <= 5).toBe(false);
      expect(y).toBe(5);
    }
    expect(r1.result.data.arrived).toBe(true);
  });

  it("walks under a leaf canopy and mines trunk logs from an adjacent ground column", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      edit: ({ set }) => {
        // Tree trunk at (9,5): logs at y=5..7, leaves above at y=8..9.
        set(9, 5, 5, LOG);
        set(9, 6, 5, LOG);
        set(9, 7, 5, LOG);
        set(9, 8, 5, LEAVES);
        set(9, 9, 5, LEAVES);
        // Leaf canopy over the ground columns (7,5) and (8,5) west of the trunk.
        set(8, 8, 5, LEAVES);
        set(8, 9, 5, LEAVES);
        set(7, 8, 5, LEAVES);
      },
    });

    // The ground columns under the canopy stand at ground level (y=5), not on top of the leaves.
    expect(w.standableY(8, 5)).toBe(5);
    expect(w.standableY(9, 5)).toBe(10); // trunk column's standing cell is on the canopy roof

    // Walking under the leaves to the column next to the trunk works.
    const move = w.apply(ROBOT1, { type: "move_to", x: 8, z: 5 });
    expectOk(move.result);
    expect(move.result.data).toEqual({
      path: [
        [6, 5, 5],
        [7, 5, 5],
        [8, 5, 5],
      ],
      moved_to: [8, 5, 5],
      arrived: true,
      steps_left: 0,
    });
    expect(w.getRobot("robot_1")).toMatchObject({ x: 8, y: 5, z: 5, facing: "east" });

    // The trunk column itself is not reachable from the ground.
    const trunk = w.apply(ROBOT1, { type: "move_to", x: 9, z: 5 });
    expectErr(trunk.result, "UNREACHABLE");
    expect(w.getRobot("robot_1")).toMatchObject({ x: 8, y: 5, z: 5 });

    // All three trunk logs are within ROBOT_REACH from the adjacent ground column.
    for (const y of [5, 6, 7]) {
      const mined = w.apply(ROBOT1, { type: "mine", x: 9, y, z: 5 });
      expectOk(mined.result);
      expect(mined.result.data.block).toBe("log");
      expect(mined.result.data.dropped).toEqual({ log: 1 });
      expect(w.getBlock(9, y, 5)).toBe(AIR);
    }
    expect(w.getRobot("robot_1")).toMatchObject({ x: 8, y: 5, z: 5, inventory: { log: 3 } });
    // The robot stays on the ground under the leaves (it does not fall or rise).
    expect(w.getRobot("robot_1")?.y).toBe(5);

    // Walking back out from under the canopy also works.
    const back = w.apply(ROBOT1, { type: "move_to", x: 5, z: 5 });
    expectOk(back.result);
    expect(back.result.data.moved_to).toEqual([5, 5, 5]);
  });

  it("rejects unknown robots", () => {
    const w = makeFlatWorld();
    expectErr(w.apply({ kind: "robot", id: "ghost" }, { type: "move_to", x: 5, z: 5 }).result, "BAD_ARGUMENT");
  });

  it("routes around the player's column when the player is between robot and target", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east")],
      player: { x: 7.5, y: 5, z: 5.5 }, // player column (7,5) is directly on the straight path
    });
    const res = w.apply(ROBOT1, { type: "move_to", x: 9, z: 5 });
    expectOk(res.result);
    const path = res.result.data.path as [number, number, number][];
    expect(path).toHaveLength(6); // Manhattan 4 + 2 to step around the player's column (7,5)
    for (const [x, , z] of path) {
      expect(x === 7 && z === 5).toBe(false);
    }
    expect(res.result.data.moved_to).toEqual([9, 5, 5]);
    expect(res.result.data.arrived).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// mine
// ---------------------------------------------------------------------------

describe("mine", () => {
  it("mines a block, adds drops to the inventory, and emits block + inventory deltas", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { wood_pickaxe: 1 })],
      edit: ({ set }) => set(6, 4, 5, STONE),
    });
    const res = w.apply(ROBOT1, { type: "mine", x: 6, y: 4, z: 5 });
    expectOk(res.result);
    expect(res.result.cost).toBe(1);
    expect(res.result.data).toEqual({
      block: "stone",
      dropped: { cobblestone: 1 },
      inventory_delta: { cobblestone: 1 },
      position: [6, 4, 5],
    });
    expect(w.getBlock(6, 4, 5)).toBe(AIR);
    expect(w.getRobot("robot_1")?.inventory).toEqual({ wood_pickaxe: 1, cobblestone: 1 });
    expect(res.deltas).toEqual([
      { kind: "block", x: 6, y: 4, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_1", items: { wood_pickaxe: 1, cobblestone: 1 } },
    ]);
    expect(res.event).toEqual({
      kind: "mine",
      payload: { block: "stone", position: [6, 4, 5], dropped: { cobblestone: 1 } },
    });
    expect(w.rev).toBe(1);
    expect(w.drainDeltas()).toEqual(res.deltas);
  });

  it("drops dirt from grass and makes the robot standing on it fall", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
    });
    const res = w.apply(ROBOT1, { type: "mine", x: 5, y: 4, z: 5 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      block: "grass",
      dropped: { dirt: 1 },
      inventory_delta: { dirt: 1 },
      position: [5, 4, 5],
    });
    expect(w.getBlock(5, 4, 5)).toBe(AIR);
    expect(w.getRobot("robot_1")).toMatchObject({ x: 5, y: 4, z: 5, inventory: { dirt: 1 } });
    expect(res.deltas).toEqual([
      { kind: "block", x: 5, y: 4, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_1", items: { dirt: 1 } },
      { kind: "robot", id: "robot_1", x: 5, y: 4, z: 5, facing: "east" },
    ]);
    expect(res.event).toEqual({
      kind: "mine",
      payload: { block: "grass", position: [5, 4, 5], dropped: { dirt: 1 } },
    });
  });

  it("makes a robot fall to the nearest solid block below when its support is removed (and leaves others alone)", () => {
    const w = makeFlatWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 5, 7, 5, "south", {}),
        makeRobot("robot_2", "Bolt", 3, 5, 5, "east", {}),
        makeRobot("robot_3", "Pip", 12, 5, 12, "north", {}),
      ],
      edit: ({ set }) => {
        // Robot 1 stands on a floating dirt block at y=6; column ground top is y=4.
        set(5, 6, 5, DIRT);
      },
    });
    const res = w.apply(ROBOT2, { type: "mine", x: 5, y: 6, z: 5 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      block: "dirt",
      dropped: { dirt: 1 },
      inventory_delta: { dirt: 1 },
      position: [5, 6, 5],
    });
    // Robot 1 falls from y=7 to y=5 (standing on the grass at y=4).
    expect(w.getRobot("robot_1")).toMatchObject({ x: 5, y: 5, z: 5, facing: "south" });
    expect(w.getRobot("robot_2")).toMatchObject({ x: 3, y: 5, z: 5 });
    expect(w.getRobot("robot_3")).toMatchObject({ x: 12, y: 5, z: 12 });
    expect(res.deltas).toEqual([
      { kind: "block", x: 5, y: 6, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_2", items: { dirt: 1 } },
      { kind: "robot", id: "robot_1", x: 5, y: 5, z: 5, facing: "south" },
    ]);
  });

  it("settleRobots falls downward under a canopy and never upward into leaves", () => {
    // Robot standing on the ground beneath a floating leaf canopy.
    const ground = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      edit: ({ set }) => {
        set(5, 9, 5, LEAVES);
        set(5, 10, 5, LEAVES);
      },
    });
    expect(ground.standableY(5, 5)).toBe(5);
    const fallen = ground.apply(ROBOT1, { type: "mine", x: 5, y: 4, z: 5 });
    expectOk(fallen.result);
    // Support removed: falls to the stone at y=3 -> y=4, NOT up to the canopy roof at y=11.
    expect(ground.getRobot("robot_1")).toMatchObject({ x: 5, y: 4, z: 5 });
    expect(fallen.deltas).toEqual([
      { kind: "block", x: 5, y: 4, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_1", items: { dirt: 1 } },
      { kind: "robot", id: "robot_1", x: 5, y: 4, z: 5, facing: "east" },
    ]);

    // Robot standing on a floating dirt block under leaf canopy: mining it drops the robot
    // to the ground below, never up onto the leaves.
    const floating = makeFlatWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 5, 7, 5, "south", {}),
        makeRobot("robot_2", "Bolt", 3, 5, 5, "east", {}),
      ],
      edit: ({ set }) => {
        set(5, 6, 5, DIRT);
        set(5, 9, 5, LEAVES);
        set(5, 10, 5, LEAVES);
      },
    });
    const mined = floating.apply(ROBOT2, { type: "mine", x: 5, y: 6, z: 5 });
    expectOk(mined.result);
    expect(floating.getRobot("robot_1")).toMatchObject({ x: 5, y: 5, z: 5, facing: "south" });
    expect(mined.deltas).toEqual([
      { kind: "block", x: 5, y: 6, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_2", items: { dirt: 1 } },
      { kind: "robot", id: "robot_1", x: 5, y: 5, z: 5, facing: "south" },
    ]);
  });

  it("gives no drops and an empty inventory_delta for leaves", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      edit: ({ set }) => set(5, 3, 5, LEAVES),
    });
    const res = w.apply(ROBOT1, { type: "mine", x: 5, y: 3, z: 5 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      block: "leaves",
      dropped: {},
      inventory_delta: {},
      position: [5, 3, 5],
    });
    expect(w.getRobot("robot_1")?.inventory).toEqual({});
    expect(res.deltas).toEqual([
      { kind: "block", x: 5, y: 3, z: 5, id: AIR },
      { kind: "inventory", actor: "robot_1", items: {} },
    ]);
  });

  it("enforces tool tiers (TOO_HARD) and bedrock (UNBREAKABLE)", () => {
    // Bare hands vs stone.
    const bare = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      edit: ({ set }) => set(6, 4, 5, STONE),
    });
    const hard = bare.apply(ROBOT1, { type: "mine", x: 6, y: 4, z: 5 });
    const hardErr = expectErr(hard.result, "TOO_HARD");
    expect(hardErr.message).toContain("needs a wood pickaxe (tier 1)");
    expect(hardErr.message).toContain("bare hands");
    expect(hard.result).toEqual({ ok: false, cost: 0, error: hardErr });
    expect(hard.deltas).toEqual([]);
    expect(hard.event).toBeNull();
    expect(bare.getBlock(6, 4, 5)).toBe(STONE);
    expect(bare.rev).toBe(0);
    expect(bare.drainDeltas()).toEqual([]);

    // Wood pickaxe vs iron ore.
    const wood = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { wood_pickaxe: 1 })],
      edit: ({ set }) => set(6, 4, 5, IRON_ORE),
    });
    const ironErr = expectErr(wood.apply(ROBOT1, { type: "mine", x: 6, y: 4, z: 5 }).result, "TOO_HARD");
    expect(ironErr.message).toContain("needs a stone pickaxe (tier 2)");
    expect(ironErr.message).toContain("wood_pickaxe");

    // Stone pickaxe vs iron ore succeeds.
    const stone = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { stone_pickaxe: 1 })],
      edit: ({ set }) => set(6, 4, 5, IRON_ORE),
    });
    const minedIron = stone.apply(ROBOT1, { type: "mine", x: 6, y: 4, z: 5 });
    expectOk(minedIron.result);
    expect(minedIron.result.data.dropped).toEqual({ iron_ore: 1 });

    // Bedrock in reach is unbreakable; out of reach is OUT_OF_REACH first.
    const bed = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { stone_pickaxe: 1 })],
      edit: ({ set }) => {
        set(5, 3, 5, BEDROCK);
        set(14, 3, 14, BEDROCK);
      },
    });
    const unbreak = bed.apply(ROBOT1, { type: "mine", x: 5, y: 3, z: 5 });
    const unbreakErr = expectErr(unbreak.result, "UNBREAKABLE");
    expect(unbreakErr.message).toContain("bedrock");
    expect(unbreakErr.message).toContain("unbreakable");
    expect(bed.getBlock(5, 3, 5)).toBe(BEDROCK);
    expect(bed.rev).toBe(0);
  });

  it("checks reach before unbreakability and reports a helpful distance message", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { stone_pickaxe: 1 })],
      edit: ({ set }) => set(14, 3, 14, BEDROCK),
    });
    const farBedrock = w.apply(ROBOT1, { type: "mine", x: 14, y: 3, z: 14 });
    expectErr(farBedrock.result, "OUT_OF_REACH");
    expect(farBedrock.deltas).toEqual([]);
    expect(farBedrock.event).toBeNull();
    expect(w.rev).toBe(0);

    const farGrass = w.apply(ROBOT1, { type: "mine", x: 11, y: 4, z: 5 });
    const err = expectErr(farGrass.result, "OUT_OF_REACH");
    // Robot chest is at (5.5, 6, 5.5); block center is at (11.5, 4.5, 5.5).
    expect(err.message).toBe("Block (11,4,5) is 6.2 blocks away; reach is 4.5.");
  });

  it("rejects air targets, out-of-bounds targets and non-integer coordinates", () => {
    const w = makeFlatWorld();
    const airErr = expectErr(w.apply(ROBOT1, { type: "mine", x: 5, y: 6, z: 5 }).result, "BAD_ARGUMENT");
    expect(airErr.message).toBe("There is no block at (5,6,5).");
    expectErr(w.apply(ROBOT1, { type: "mine", x: 16, y: 4, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "mine", x: 5, y: -1, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "mine", x: 5, y: 16, z: 5 }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "mine", x: 5.5, y: 4, z: 5 }).result, "BAD_ARGUMENT");
    // Out of bounds is detected before reach.
    expectErr(w.apply(ROBOT1, { type: "mine", x: 100, y: 4, z: 100 }).result, "BAD_ARGUMENT");
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("works for the player actor: drops go to the player inventory and the player does not fall", () => {
    const w = makeFlatWorld({
      player: { inventory: {} },
    });
    const res = w.apply(PLAYER, { type: "mine", x: 8, y: 4, z: 8 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      block: "grass",
      dropped: { dirt: 1 },
      inventory_delta: { dirt: 1 },
      position: [8, 4, 8],
    });
    expect(w.getBlock(8, 4, 8)).toBe(AIR);
    expect(w.getPlayer().inventory).toEqual({ dirt: 1 });
    expect(w.getPlayer()).toMatchObject({ x: 8.5, y: 5, z: 8.5 });
    expect(res.deltas).toEqual([
      { kind: "block", x: 8, y: 4, z: 8, id: AIR },
      { kind: "inventory", actor: "player", items: { dirt: 1 } },
    ]);
    expect(res.event?.kind).toBe("mine");
  });
});

// ---------------------------------------------------------------------------
// place
// ---------------------------------------------------------------------------

describe("place", () => {
  it("places a block from the inventory, consumes one item, and emits deltas", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 2 })],
    });
    const res = w.apply(ROBOT1, { type: "place", x: 6, y: 5, z: 5, block: "planks" });
    expectOk(res.result);
    expect(res.result.cost).toBe(1);
    expect(res.result.data).toEqual({
      placed: "planks",
      position: [6, 5, 5],
      inventory_delta: { planks: -1 },
    });
    expect(w.getBlock(6, 5, 5)).toBe(PLANKS);
    expect(w.getRobot("robot_1")?.inventory).toEqual({ planks: 1 });
    expect(res.deltas).toEqual([
      { kind: "block", x: 6, y: 5, z: 5, id: PLANKS },
      { kind: "inventory", actor: "robot_1", items: { planks: 1 } },
    ]);
    expect(res.event).toEqual({
      kind: "place",
      payload: { placed: "planks", position: [6, 5, 5], inventory_delta: { planks: -1 } },
    });
    expect(w.rev).toBe(1);
    expect(w.drainDeltas()).toEqual(res.deltas);
  });

  it("removes the inventory key when the last item is placed", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 1 })],
    });
    const res = w.apply(ROBOT1, { type: "place", x: 6, y: 5, z: 5, block: "planks" });
    expectOk(res.result);
    expect(w.getRobot("robot_1")?.inventory).toEqual({});
    expect(res.deltas).toEqual([
      { kind: "block", x: 6, y: 5, z: 5, id: PLANKS },
      { kind: "inventory", actor: "robot_1", items: {} },
    ]);
  });

  it("rejects unplaceable blocks with a list of placeable blocks", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 2, stick: 1 })],
    });
    for (const block of ["bedrock", "air", "stick", "wood_pickaxe", "foo"]) {
      const err = expectErr(w.apply(ROBOT1, { type: "place", x: 6, y: 5, z: 5, block }).result, "BAD_ARGUMENT");
      for (const placeable of ["planks", "cobblestone", "dirt", "stone", "sand", "log", "leaves", "grass"]) {
        expect(err.message).toContain(placeable);
      }
    }
    // Block validation happens before bounds validation.
    const err2 = expectErr(
      w.apply(ROBOT1, { type: "place", x: 99, y: 99, z: 99, block: "foo" }).result,
      "BAD_ARGUMENT",
    );
    expect(err2.message).toContain("cannot be placed");
    expect(w.rev).toBe(0);
  });

  it("rejects out-of-bounds, occupied, out-of-reach and non-adjacent cells", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 10 })],
    });
    expectErr(w.apply(ROBOT1, { type: "place", x: 16, y: 5, z: 5, block: "planks" }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "place", x: 5, y: -1, z: 5, block: "planks" }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "place", x: 5.5, y: 5, z: 5, block: "planks" }).result, "BAD_ARGUMENT");

    const blocked = expectErr(w.apply(ROBOT1, { type: "place", x: 5, y: 4, z: 5, block: "planks" }).result, "BLOCKED");
    expect(blocked.message).toBe("Cell (5,4,5) is already occupied by grass.");

    const far = expectErr(w.apply(ROBOT1, { type: "place", x: 12, y: 5, z: 5, block: "planks" }).result, "OUT_OF_REACH");
    expect(far.message).toBe("Block (12,5,5) is 7.0 blocks away; reach is 4.5.");

    expectErr(w.apply(ROBOT1, { type: "place", x: 5, y: 8, z: 5, block: "planks" }).result, "NOT_ADJACENT");
    expect(w.getRobot("robot_1")?.inventory).toEqual({ planks: 10 });
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("rejects cells occupied by robots (feet or head, naming the robot)", () => {
    const w = makeFlatWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 10 }),
        makeRobot("robot_2", "Bolt", 7, 5, 5, "west", {}),
      ],
      edit: ({ set }) => {
        // Make the head cell (7,6,5) adjacent to a block so adjacency passes first.
        set(8, 6, 5, STONE);
      },
    });
    const feet = expectErr(w.apply(ROBOT1, { type: "place", x: 7, y: 5, z: 5, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(feet.message).toContain("Bolt");
    expect(feet.message).toContain("robot_2");
    const head = expectErr(w.apply(ROBOT1, { type: "place", x: 7, y: 6, z: 5, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(head.message).toContain("Bolt");
    // Own feet cell is also occupied (by the acting robot itself).
    const self = expectErr(w.apply(ROBOT1, { type: "place", x: 5, y: 5, z: 5, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(self.message).toContain("Rusty");
    expect(w.getRobot("robot_1")?.inventory).toEqual({ planks: 10 });
    expect(w.rev).toBe(0);
  });

  it("rejects cells intersecting the player AABB (with placement margin)", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", { planks: 10 })],
      player: { x: 8.5, y: 5, z: 8.5 },
    });
    const ownCell = expectErr(w.apply(ROBOT1, { type: "place", x: 8, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(ownCell.message).toBe("Cell (8,5,8) is occupied: the player is standing there.");

    // Margin case: player at x=8.7 -> AABB (with +0.05 margin) reaches x=9.05, overlapping cell (9,5,8).
    const marginWorld = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 7, 5, 8, "east", { planks: 10 })],
      player: { x: 8.7, y: 5, z: 8.5 },
    });
    const margin = expectErr(
      marginWorld.apply(ROBOT1, { type: "place", x: 9, y: 5, z: 8, block: "planks" }).result,
      "TARGET_OCCUPIED",
    );
    expect(margin.message).toContain("the player is standing there.");
    // A cell diagonally beyond the margin is still allowed.
    const okRes = marginWorld.apply(ROBOT1, { type: "place", x: 9, y: 5, z: 9, block: "planks" });
    expectOk(okRes.result);
    expect(marginWorld.getBlock(9, 5, 9)).toBe(PLANKS);
    expect(w.rev).toBe(0);
  });

  it("requires the actor to hold the block (NO_ITEM) and checks it last", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
    });
    const err = expectErr(w.apply(ROBOT1, { type: "place", x: 6, y: 5, z: 5, block: "planks" }).result, "NO_ITEM");
    expect(err.message).toContain("planks");
    expect(w.getBlock(6, 5, 5)).toBe(AIR);
    expect(w.rev).toBe(0);
  });

  it("works for the player actor with player-targeted inventory deltas", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      player: { inventory: { planks: 2 } },
    });
    const res = w.apply(PLAYER, { type: "place", x: 9, y: 5, z: 9, block: "planks" });
    expectOk(res.result);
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

    // Player cannot place inside their own AABB.
    const self = expectErr(w.apply(PLAYER, { type: "place", x: 8, y: 5, z: 8, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(self.message).toContain("the player is standing there.");

    // Player cannot place into a robot's cell either (robot_1 at (5,5,5) is within 5 of the player's eye).
    const robotCell = expectErr(w.apply(PLAYER, { type: "place", x: 5, y: 5, z: 5, block: "planks" }).result, "TARGET_OCCUPIED");
    expect(robotCell.message).toContain("Rusty");
  });
});

// ---------------------------------------------------------------------------
// craft
// ---------------------------------------------------------------------------

describe("craft", () => {
  it("crafts planks, sticks, and pickaxes with net inventory deltas", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { log: 2 })],
    });
    const res = w.apply(ROBOT1, { type: "craft", recipe: "planks", count: 1 });
    expectOk(res.result);
    expect(res.result.cost).toBe(1);
    expect(res.result.data).toEqual({
      recipe: "planks",
      count: 1,
      inventory_delta: { log: -1, planks: 4 },
    });
    expect(w.getRobot("robot_1")?.inventory).toEqual({ log: 1, planks: 4 });
    expect(res.deltas).toEqual([
      { kind: "inventory", actor: "robot_1", items: { log: 1, planks: 4 } },
    ]);
    expect(res.event).toEqual({
      kind: "craft",
      payload: { recipe: "planks", count: 1, inventory_delta: { log: -1, planks: 4 } },
    });
    expect(w.rev).toBe(1);

    // Second call: count 2 consumes the last log; zero-count keys are removed.
    const w2 = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { log: 2 })],
    });
    const res2 = w2.apply(ROBOT1, { type: "craft", recipe: "planks", count: 2 });
    expectOk(res2.result);
    expect(res2.result.data).toEqual({
      recipe: "planks",
      count: 2,
      inventory_delta: { log: -2, planks: 8 },
    });
    expect(w2.getRobot("robot_1")?.inventory).toEqual({ planks: 8 });
    expect(res2.deltas).toEqual([{ kind: "inventory", actor: "robot_1", items: { planks: 8 } }]);

    const w3 = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 4 })],
    });
    const sticks = w3.apply(ROBOT1, { type: "craft", recipe: "stick", count: 1 });
    expectOk(sticks.result);
    expect(sticks.result.data.inventory_delta).toEqual({ planks: -2, stick: 4 });
    expect(w3.getRobot("robot_1")?.inventory).toEqual({ planks: 2, stick: 4 });

    const w4 = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 3, stick: 4, cobblestone: 3 })],
    });
    const pick = w4.apply(ROBOT1, { type: "craft", recipe: "wood_pickaxe", count: 1 });
    expectOk(pick.result);
    expect(pick.result.data.inventory_delta).toEqual({ planks: -3, stick: -2, wood_pickaxe: 1 });
    expect(w4.getRobot("robot_1")?.inventory).toEqual({ stick: 2, cobblestone: 3, wood_pickaxe: 1 });
    const stonePick = w4.apply(ROBOT1, { type: "craft", recipe: "stone_pickaxe", count: 1 });
    expectOk(stonePick.result);
    expect(stonePick.result.data.inventory_delta).toEqual({ cobblestone: -3, stick: -2, stone_pickaxe: 1 });
    expect(w4.getRobot("robot_1")?.inventory).toEqual({ wood_pickaxe: 1, stone_pickaxe: 1 });
  });

  it("rejects insufficient materials with a helpful NO_ITEM message", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { log: 1, planks: 1 })],
    });
    const noLog = expectErr(w.apply(ROBOT1, { type: "craft", recipe: "planks", count: 2 }).result, "NO_ITEM");
    expect(noLog.message).toContain("log x2 needed");
    expect(noLog.message).toContain("have 1");

    const pick = expectErr(w.apply(ROBOT1, { type: "craft", recipe: "wood_pickaxe", count: 1 }).result, "NO_ITEM");
    expect(pick.message).toContain("planks x3 needed (have 1)");
    expect(pick.message).toContain("stick x2 needed (have 0)");
    expect(w.getRobot("robot_1")?.inventory).toEqual({ log: 1, planks: 1 });
    expect(w.rev).toBe(0);
    expect(w.drainDeltas()).toEqual([]);
  });

  it("rejects unknown recipes and invalid counts with BAD_ARGUMENT", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { log: 10 })],
    });
    const unknown = expectErr(w.apply(ROBOT1, { type: "craft", recipe: "sword", count: 1 }).result, "BAD_ARGUMENT");
    for (const name of ["planks", "stick", "wood_pickaxe", "stone_pickaxe"]) {
      expect(unknown.message).toContain(name);
    }
    for (const count of [0, -1, 9, 1.5, NaN]) {
      expectErr(w.apply(ROBOT1, { type: "craft", recipe: "planks", count }).result, "BAD_ARGUMENT");
    }
    expectErr(
      w.apply(ROBOT1, { type: "craft", recipe: "planks", count: "2" as unknown as number }).result,
      "BAD_ARGUMENT",
    );
    expect(w.rev).toBe(0);
    expect(w.getRobot("robot_1")?.inventory).toEqual({ log: 10 });
  });

  it("works for the player actor (craft is allowed for both)", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", {})],
      player: { inventory: { log: 1 } },
    });
    const res = w.apply(PLAYER, { type: "craft", recipe: "planks", count: 1 });
    expectOk(res.result);
    expect(res.result.data).toEqual({
      recipe: "planks",
      count: 1,
      inventory_delta: { log: -1, planks: 4 },
    });
    expect(w.getPlayer().inventory).toEqual({ planks: 4 });
    expect(res.deltas).toEqual([{ kind: "inventory", actor: "player", items: { planks: 4 } }]);
    expect(res.event).toEqual({
      kind: "craft",
      payload: { recipe: "planks", count: 1, inventory_delta: { log: -1, planks: 4 } },
    });
  });
});

// ---------------------------------------------------------------------------
// say
// ---------------------------------------------------------------------------

describe("say", () => {
  it("trims text, costs 1, emits a say event with no deltas", () => {
    const w = makeFlatWorld();
    const res = w.apply(ROBOT1, { type: "say", text: "  Hello, world!  " });
    expectOk(res.result);
    expect(res.result).toEqual({ ok: true, cost: 1, data: { sent: true } });
    expect(res.deltas).toEqual([]);
    expect(res.event).toEqual({ kind: "say", payload: { text: "Hello, world!" } });
    expect(w.rev).toBe(1);
    expect(w.drainDeltas()).toEqual([]);
    expect(res.result.cost).toBe(1);
  });

  it("validates trimmed length limits and accepts up to SAY_MAX_LEN chars", () => {
    const w = makeFlatWorld();
    expectErr(w.apply(ROBOT1, { type: "say", text: "" }).result, "BAD_ARGUMENT");
    expectErr(w.apply(ROBOT1, { type: "say", text: "   \n\t " }).result, "BAD_ARGUMENT");
    const tooLong = "x".repeat(SAY_MAX_LEN + 1);
    const err = expectErr(w.apply(ROBOT1, { type: "say", text: tooLong }).result, "BAD_ARGUMENT");
    expect(err.message).toContain(String(SAY_MAX_LEN));
    expectErr(w.apply(ROBOT1, { type: "say", text: 42 as unknown as string }).result, "BAD_ARGUMENT");
    expect(w.rev).toBe(0);

    const max = w.apply(ROBOT1, { type: "say", text: "  " + "y".repeat(SAY_MAX_LEN) + "  " });
    expectOk(max.result);
    expect(max.event?.payload.text).toBe("y".repeat(SAY_MAX_LEN));
  });

  it("also works for the player actor", () => {
    const w = makeFlatWorld();
    const res = w.apply(PLAYER, { type: "say", text: " hi from the player " });
    expectOk(res.result);
    expect(res.event).toEqual({ kind: "say", payload: { text: "hi from the player" } });
    expect(res.deltas).toEqual([]);
    expect(w.rev).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Deltas, rev, drainDeltas
// ---------------------------------------------------------------------------

describe("deltas, revisions and pending buffer", () => {
  it("accumulates deltas from successful applies in order, skips failures, and drains once", () => {
    const w = makeFlatWorld({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { log: 2, planks: 1 })],
    });
    const all: Delta[] = [];
    const record = (r: ReturnType<WorldSim["apply"]>): void => {
      all.push(...r.deltas);
    };

    const move = w.apply(ROBOT1, { type: "move_to", x: 6, z: 5 });
    expectOk(move.result);
    record(move);
    expect(w.rev).toBe(1);

    const say = w.apply(ROBOT1, { type: "say", text: "hello" });
    expectOk(say.result);
    record(say);
    expect(say.deltas).toEqual([]);
    expect(w.rev).toBe(2);

    const failed = w.apply(ROBOT1, { type: "mine", x: 6, y: 10, z: 5 });
    expectErr(failed.result, "BAD_ARGUMENT");
    expect(failed.deltas).toEqual([]);
    expect(w.rev).toBe(2);

    const craft = w.apply(ROBOT1, { type: "craft", recipe: "planks", count: 1 });
    expectOk(craft.result);
    record(craft);
    expect(w.rev).toBe(3);

    const place = w.apply(ROBOT1, { type: "place", x: 7, y: 5, z: 5, block: "planks" });
    expectOk(place.result);
    record(place);
    expect(w.rev).toBe(4);

    const mine = w.apply(ROBOT1, { type: "mine", x: 6, y: 4, z: 5 });
    expectOk(mine.result);
    record(mine);
    expect(w.rev).toBe(5);

    // The pending buffer contains exactly the deltas returned by the successful calls.
    const drained = w.drainDeltas();
    expect(drained).toEqual(all);
    // move (1 robot) + craft (1 inventory) + place (block + inventory) + mine (block + inventory + falling robot)
    expect(drained.length).toBe(1 + 1 + 2 + 3);
    expect(w.drainDeltas()).toEqual([]);

    // Inventory deltas are full snapshots under the actor's id.
    const inventoryDeltas = drained.filter((d): d is Extract<Delta, { kind: "inventory" }> => d.kind === "inventory");
    expect(inventoryDeltas.map((d) => d.actor)).toEqual(["robot_1", "robot_1", "robot_1"]);
    expect(inventoryDeltas[0].items).toEqual({ log: 1, planks: 5 });
    expect(inventoryDeltas[1].items).toEqual({ log: 1, planks: 4 });
    expect(inventoryDeltas[2].items).toEqual({ log: 1, planks: 4, dirt: 1 });
    expect(w.getRobot("robot_1")?.inventory).toEqual({ log: 1, planks: 4, dirt: 1 });
  });

  it("rejects unknown action types without changing state", () => {
    const w = makeFlatWorld();
    const res = w.apply(ROBOT1, { type: "fly" } as unknown as Parameters<WorldSim["apply"]>[1]);
    expectErr(res.result, "BAD_ARGUMENT");
    expect(res.deltas).toEqual([]);
    expect(res.event).toBeNull();
    expect(w.rev).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// serialize / fromSave
// ---------------------------------------------------------------------------

describe("serialize / fromSave", () => {
  it("round-trips a generated world exactly", () => {
    const w = WorldSim.createNew(DEFAULT_SEED);
    expectOk(w.apply(ROBOT1, { type: "say", text: "hi" }).result);
    const saved = w.serialize();
    expect(saved.rev).toBe(1);
    const restored = WorldSim.fromSave(saved);
    const saved2 = restored.serialize();
    expect(saved2.seed).toBe(saved.seed);
    expect(saved2.size).toEqual(saved.size);
    expect(saved2.rev).toBe(saved.rev);
    expect(Buffer.compare(Buffer.from(saved2.blocks), Buffer.from(saved.blocks))).toBe(0);
    expect(saved2.robots).toEqual(saved.robots);
    expect(saved2.player).toEqual(saved.player);
    expect(restored.getRobot("robot_1")).toEqual(w.getRobot("robot_1"));
  });

  it("accepts any world size (16x16x16) and copies all inputs/outputs", () => {
    const save = makeFlatSave({
      robots: [makeRobot("robot_1", "Rusty", 5, 5, 5, "east", { planks: 3 })],
      player: { inventory: { dirt: 2 } },
    });
    const w = WorldSim.fromSave(save);
    expect(w.size).toEqual({ x: 16, y: 16, z: 16 });
    expect(w.getBlock(5, 4, 5)).toBe(GRASS);
    expect(w.getBlock(5, 5, 5)).toBe(AIR);
    expect(w.getBlock(-1, 4, 5)).toBe(AIR);
    expect(w.getBlock(16, 4, 5)).toBe(AIR);

    // Mutating the save after load does not affect the world.
    save.blocks[0] = STONE;
    save.robots[0].inventory.planks = 999;
    save.player.inventory.dirt = 999;
    expect(w.getBlock(0, 0, 0)).toBe(BEDROCK);
    expect(w.getRobot("robot_1")?.inventory).toEqual({ planks: 3 });
    expect(w.getPlayer().inventory).toEqual({ dirt: 2 });

    // Mutating returned copies does not affect the world.
    const r = w.getRobot("robot_1")!;
    r.x = 10;
    r.inventory.planks = 0;
    expect(w.getRobot("robot_1")).toMatchObject({ x: 5, inventory: { planks: 3 } });
    const robots = w.getRobots();
    robots[0].name = "Hacked";
    robots.push(makeRobot("evil", "Evil", 1, 5, 1));
    expect(w.getRobots()).toHaveLength(1);
    expect(w.getRobot("robot_1")?.name).toBe("Rusty");
    const p = w.getPlayer();
    p.name = "Mallory";
    p.inventory.dirt = 0;
    expect(w.getPlayer().name).toBe("Alex");
    expect(w.getPlayer().inventory).toEqual({ dirt: 2 });

    // Mutating a serialized block copy does not affect the world; serialize returns a fresh copy.
    const out = w.serialize();
    out.blocks[0] = AIR;
    expect(w.getBlock(0, 0, 0)).toBe(BEDROCK);
    const out2 = w.serialize();
    expect(out2.blocks[0]).toBe(BEDROCK);
    expect(out2.blocks).not.toBe(out.blocks);
  });

  it("rejects malformed save data", () => {
    const save = makeFlatSave();
    expect(() => WorldSim.fromSave({ ...save, blocks: new Uint8Array(3) })).toThrow();
  });
});
