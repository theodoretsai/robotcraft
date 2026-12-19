import { describe, it, expect } from "vitest";
import { AIR, BEDROCK, GRASS, LEAVES, LOG, MOVE_MAX_STEPS, STONE } from "shared";
import { findPath, isSolidId, NEIGHBOR_DIRS, facingFromDelta, standingY } from "../src/world/pathfind.ts";
import type { PathWorld } from "../src/world/pathfind.ts";

interface TestWorldOpts {
  groundTop?: number;
  blocked?: Array<[number, number]>;
  edit?: (set: (x: number, y: number, z: number, id: number) => void) => void;
}

interface TestWorld {
  world: PathWorld;
  set(x: number, y: number, z: number, id: number): void;
  get(x: number, y: number, z: number): number;
}

/** Small flat test world: y=0 bedrock, 1..groundTop-1 stone, groundTop grass. */
function makeWorld(sx: number, sy: number, sz: number, opts: TestWorldOpts = {}): TestWorld {
  const groundTop = opts.groundTop ?? 2;
  const blocks = new Uint8Array(sx * sy * sz);
  const get = (x: number, y: number, z: number): number => {
    if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz) return AIR;
    return blocks[x + sx * (z + sz * y)];
  };
  const set = (x: number, y: number, z: number, id: number): void => {
    if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz) return;
    blocks[x + sx * (z + sz * y)] = id;
  };
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      set(x, 0, z, BEDROCK);
      for (let y = 1; y < groundTop; y++) set(x, y, z, STONE);
      set(x, groundTop, z, GRASS);
    }
  }
  opts.edit?.(set);
  const blocked = new Set((opts.blocked ?? []).map(([x, z]) => `${x},${z}`));
  const world: PathWorld = {
    size: { x: sx, y: sy, z: sz },
    getBlock: get,
    isColumnBlocked: (x, z) => blocked.has(`${x},${z}`),
  };
  return { world, set, get };
}

/** Asserts every step of `path` obeys the movement rules and ends on the goal column. */
function assertValidPath(
  path: [number, number, number][],
  start: { x: number; y: number; z: number },
  goal: { x: number; z: number },
  world: PathWorld,
): void {
  let px = start.x;
  let py = start.y;
  let pz = start.z;
  for (const [x, y, z] of path) {
    expect(Math.abs(x - px) + Math.abs(z - pz)).toBe(1);
    expect(y).toBe(standingY(world, x, z)); // standing cell = lowest valid 2-cell gap
    expect(isSolidId(world.getBlock(x, y - 1, z))).toBe(true); // support below
    expect(y - py).toBeLessThanOrEqual(1);
    expect(isSolidId(world.getBlock(x, y, z))).toBe(false);
    expect(isSolidId(world.getBlock(x, y + 1, z))).toBe(false);
    expect(world.isColumnBlocked(x, z)).toBe(false);
    px = x;
    py = y;
    pz = z;
  }
  expect([px, pz]).toEqual([goal.x, goal.z]);
}

describe("findPath", () => {
  it("finds a straight path over flat ground", () => {
    const { world } = makeWorld(9, 8, 9);
    const res = findPath(world, { x: 1, y: 3, z: 1 }, { x: 5, z: 1 });
    expect(res.found).toBe(true);
    expect(res.path).toEqual([
      [2, 3, 1],
      [3, 3, 1],
      [4, 3, 1],
      [5, 3, 1],
    ]);
    assertValidPath(res.path, { x: 1, y: 3, z: 1 }, { x: 5, z: 1 }, world);
  });

  it("returns an empty path when already on the goal column", () => {
    const { world } = makeWorld(9, 8, 9);
    const res = findPath(world, { x: 4, y: 3, z: 4 }, { x: 4, z: 4 });
    expect(res).toEqual({ found: true, path: [] });
  });

  it("allows stepping up exactly one block", () => {
    const { world } = makeWorld(9, 8, 9, {
      edit: (set) => {
        set(3, 3, 1, STONE); // column (3,1) top = 3 -> standing y = 4 (one higher)
      },
    });
    const res = findPath(world, { x: 1, y: 3, z: 1 }, { x: 5, z: 1 });
    expect(res.found).toBe(true);
    expect(res.path).toEqual([
      [2, 3, 1],
      [3, 4, 1],
      [4, 3, 1],
      [5, 3, 1],
    ]);
    assertValidPath(res.path, { x: 1, y: 3, z: 1 }, { x: 5, z: 1 }, world);

    // Stepping up onto a single adjacent raised column is allowed as the only step.
    const up = findPath(world, { x: 2, y: 3, z: 1 }, { x: 3, z: 1 });
    expect(up).toEqual({ found: true, path: [[3, 4, 1]] });
  });

  it("blocks stepping up two or more blocks", () => {
    const { world } = makeWorld(9, 8, 9, {
      edit: (set) => {
        // Column (3,4) has top 4 -> standing y = 5, which is 2 above ground standing y = 3.
        set(3, 3, 4, STONE);
        set(3, 4, 4, STONE);
      },
    });
    const res = findPath(world, { x: 2, y: 3, z: 4 }, { x: 3, z: 4 });
    expect(res).toEqual({ found: false, path: [] });

    // A 2-high wall spanning the whole world cannot be climbed or bypassed.
    const walled = makeWorld(9, 8, 9, {
      edit: (set) => {
        for (let z = 0; z < 9; z++) {
          set(4, 3, z, STONE);
          set(4, 4, z, STONE);
        }
      },
    });
    const blocked = findPath(walled.world, { x: 1, y: 3, z: 4 }, { x: 7, z: 4 });
    expect(blocked).toEqual({ found: false, path: [] });
  });

  it("allows arbitrary drops but cannot climb back up", () => {
    const { world } = makeWorld(9, 8, 9, {
      edit: (set) => {
        // Start on a 3-high pillar at column (1,1): top = 5 -> standing y = 6.
        set(1, 3, 1, STONE);
        set(1, 4, 1, STONE);
        set(1, 5, 1, GRASS);
      },
    });
    const down = findPath(world, { x: 1, y: 6, z: 1 }, { x: 5, z: 1 });
    expect(down.found).toBe(true);
    expect(down.path[0]).toEqual([2, 3, 1]); // 3-block drop in one step
    expect(down.path[down.path.length - 1]).toEqual([5, 3, 1]);
    assertValidPath(down.path, { x: 1, y: 6, z: 1 }, { x: 5, z: 1 }, world);

    const up = findPath(world, { x: 5, y: 3, z: 1 }, { x: 1, z: 1 });
    expect(up).toEqual({ found: false, path: [] });
  });

  it("routes around obstacles", () => {
    const wallColumns = new Set<string>();
    const { world } = makeWorld(9, 8, 9, {
      edit: (set) => {
        // 2-high wall at x=4 for z=2..6; only gaps at z=0,1 and z=7,8.
        for (let z = 2; z <= 6; z++) {
          set(4, 3, z, STONE);
          set(4, 4, z, STONE);
          wallColumns.add(`4,${z}`);
        }
      },
    });
    const start = { x: 1, y: 3, z: 4 };
    const goal = { x: 7, z: 4 };
    const res = findPath(world, start, goal);
    expect(res.found).toBe(true);
    expect(res.path.length).toBe(12); // 3 north/south + 6 east + 3 back
    for (const [x, y, z] of res.path) {
      expect(wallColumns.has(`${x},${z}`)).toBe(false);
      expect(y).toBe(3);
    }
    assertValidPath(res.path, start, goal, world);
  });

  it("treats occupied columns as impassable (including the goal)", () => {
    const start = { x: 1, y: 3, z: 3 };
    const goal = { x: 4, z: 3 };
    const { world } = makeWorld(9, 8, 9, { blocked: [[2, 3]] });
    const res = findPath(world, start, goal);
    expect(res.found).toBe(true);
    // Direct route is blocked; detour adds 2 steps (Manhattan 3 -> 5).
    expect(res.path.length).toBe(5);
    for (const [x, , z] of res.path) {
      expect(x === 2 && z === 3).toBe(false);
    }
    assertValidPath(res.path, start, goal, world);

    // Goal column occupied -> unreachable.
    const goalBlocked = makeWorld(9, 8, 9, { blocked: [[4, 3]] });
    expect(findPath(goalBlocked.world, start, goal)).toEqual({ found: false, path: [] });

    // Blocking several columns in a row forces a longer detour around them.
    const rowBlocked = makeWorld(9, 8, 9, {
      blocked: [
        [2, 3],
        [3, 3],
        [4, 3],
        [5, 3],
      ],
    });
    const farGoal = { x: 6, z: 3 };
    const detour = findPath(rowBlocked.world, start, farGoal);
    expect(detour.found).toBe(true);
    expect(detour.path.length).toBe(7); // Manhattan 5 + 2 to step around the blocked row
    assertValidPath(detour.path, start, farGoal, rowBlocked.world);
  });

  it("is deterministic and explores neighbors in N, E, S, W order", () => {
    // Symmetric detour: going north first (N before S) must win.
    const { world } = makeWorld(9, 8, 9, { blocked: [[2, 3]] });
    const start = { x: 1, y: 3, z: 3 };
    const goal = { x: 3, z: 3 };
    const a = findPath(world, start, goal);
    const b = findPath(world, start, goal);
    expect(a).toEqual(b);
    expect(a.found).toBe(true);
    expect(a.path).toEqual([
      [1, 3, 2],
      [2, 3, 2],
      [3, 3, 2],
      [3, 3, 3],
    ]);

    // Open diagonal: deterministic, shortest, and every step is a valid 4-neighbor move.
    const open = makeWorld(9, 8, 9);
    const s2 = { x: 1, y: 3, z: 1 };
    const g2 = { x: 3, z: 3 };
    const p1 = findPath(open.world, s2, g2);
    const p2 = findPath(open.world, s2, g2);
    expect(p1).toEqual(p2);
    expect(p1.found).toBe(true);
    expect(p1.path.length).toBe(4);
    assertValidPath(p1.path, s2, g2, open.world);
  });

  it("returns the full path even when it is longer than MOVE_MAX_STEPS", () => {
    const { world } = makeWorld(14, 5, 5);
    const start = { x: 1, y: 3, z: 2 };
    const goal = { x: 12, z: 2 };
    const res = findPath(world, start, goal);
    expect(res.found).toBe(true);
    expect(res.path.length).toBe(11);
    expect(res.path[0]).toEqual([2, 3, 2]);
    expect(res.path[res.path.length - 1]).toEqual([12, 3, 2]);
    assertValidPath(res.path, start, goal, world);

    // A caller can take the first MOVE_MAX_STEPS cells as a valid prefix; the rest remain.
    expect(MOVE_MAX_STEPS).toBe(8);
    const prefix = res.path.slice(0, MOVE_MAX_STEPS);
    expect(prefix).toHaveLength(8);
    expect(prefix[prefix.length - 1]).toEqual([9, 3, 2]);
    let px = start.x;
    let py = start.y;
    let pz = start.z;
    for (const [x, y, z] of prefix) {
      expect(Math.abs(x - px) + Math.abs(z - pz)).toBe(1);
      expect(y - py).toBeLessThanOrEqual(1);
      px = x;
      py = y;
      pz = z;
    }
    expect(res.path.length - prefix.length).toBe(3); // steps_left
  });

  it("returns not found for out-of-bounds goals, empty columns and impossible starts", () => {
    const { world } = makeWorld(9, 8, 9, {
      edit: (set) => {
        for (let y = 0; y < 8; y++) set(5, y, 0, AIR); // column (5,0) has no solid block
      },
    });
    expect(findPath(world, { x: 1, y: 3, z: 1 }, { x: 9, z: 1 })).toEqual({ found: false, path: [] });
    expect(findPath(world, { x: 1, y: 3, z: 1 }, { x: 1, z: -1 })).toEqual({ found: false, path: [] });
    expect(findPath(world, { x: 1, y: 3, z: 1 }, { x: 5, z: 0 })).toEqual({ found: false, path: [] });
    expect(findPath(world, { x: -1, y: 3, z: 1 }, { x: 5, z: 1 })).toEqual({ found: false, path: [] });
    expect(standingY(world, 5, 0)).toBe(-1);
    expect(standingY(world, -1, 0)).toBe(-1);
  });

  it("standingY picks the lowest two-cell gap with solid support", () => {
    const { world } = makeWorld(9, 10, 9, {
      edit: (set) => {
        // (3,3): leaves floating at y=5,6 over flat ground -> standable at ground level y=3.
        set(3, 5, 3, LEAVES);
        set(3, 6, 3, LEAVES);
        // (4,4): a floating stone at y=4 blocks the head cell of y=3 -> standing cell moves to y=5.
        set(4, 4, 4, STONE);
        // (5,5): completely empty column -> not standable.
        for (let y = 0; y < 10; y++) set(5, y, 5, AIR);
        // (6,6): a solid block only at the very top (y=9 > SY-2) -> no standable cell.
        for (let y = 0; y < 9; y++) set(6, y, 6, AIR);
        set(6, 9, 6, STONE);
        // (7,7): a solid block at y=1 with nothing below -> standable at y=2 (lowest gap).
        for (let y = 0; y < 10; y++) set(7, y, 7, AIR);
        set(7, 1, 7, STONE);
      },
    });
    expect(standingY(world, 3, 3)).toBe(3); // ground beneath the leaves
    expect(standingY(world, 4, 4)).toBe(5); // on top of the floating block
    expect(standingY(world, 5, 5)).toBe(-1); // nothing to stand on
    expect(standingY(world, 6, 6)).toBe(-1); // only a block at y=9; [1, SY-2] has no gap
    expect(standingY(world, 7, 7)).toBe(2); // lowest gap above the y=1 block
    expect(standingY(world, -1, 0)).toBe(-1);
    expect(standingY(world, 9, 0)).toBe(-1);
    expect(standingY(world, 0, 9)).toBe(-1);
  });

  it("walks beneath a leaf canopy while the trunk column stays an impassable obstacle", () => {
    const { world } = makeWorld(9, 12, 9, {
      edit: (set) => {
        // Tree trunk at (4,4): 3 logs, leaves overhead at y=6,7 (standing cell on the roof).
        set(4, 3, 4, LOG);
        set(4, 4, 4, LOG);
        set(4, 5, 4, LOG);
        set(4, 6, 4, LEAVES);
        set(4, 7, 4, LEAVES);
        // Leaf canopy at y=5,6 over the 8 surrounding columns (ground stays standable at y=3).
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dz === 0) continue;
            set(4 + dx, 5, 4 + dz, LEAVES);
            set(4 + dx, 6, 4 + dz, LEAVES);
          }
        }
      },
    });

    // Canopy columns are standable at ground level; the trunk column's standing cell is on the canopy roof.
    expect(standingY(world, 5, 4)).toBe(3);
    expect(standingY(world, 4, 3)).toBe(3);
    expect(standingY(world, 3, 3)).toBe(3);
    expect(standingY(world, 4, 4)).toBe(8);

    // Walking from the west side to the east side detours around the trunk (through the canopy columns).
    const start = { x: 1, y: 3, z: 4 };
    const goal = { x: 5, z: 4 };
    const res = findPath(world, start, goal);
    expect(res.found).toBe(true);
    expect(res.path.length).toBe(6); // Manhattan 4 + 2 to step around the trunk column
    for (const [x, y, z] of res.path) {
      expect(x === 4 && z === 4).toBe(false);
      expect(y).toBe(3); // robot stays at ground level beneath the leaves
    }
    assertValidPath(res.path, start, goal, world);

    // Moving directly between two ground-level columns under the canopy works (W -> NW -> N).
    const under = findPath(world, { x: 3, y: 3, z: 4 }, { x: 4, z: 3 });
    expect(under).toEqual({
      found: true,
      path: [
        [3, 3, 3],
        [4, 3, 3],
      ],
    });

    // The trunk column itself has its standing cell on the canopy roof and cannot be reached from the ground.
    expect(findPath(world, start, { x: 4, z: 4 })).toEqual({ found: false, path: [] });
    // Nor can the robot climb onto the trunk from an adjacent ground column.
    expect(findPath(world, { x: 4, y: 3, z: 3 }, { x: 4, z: 4 })).toEqual({ found: false, path: [] });
  });

  it("exposes fixed neighbor order N, E, S, W and matching facing helpers", () => {
    expect(NEIGHBOR_DIRS.map((d) => d.facing)).toEqual(["north", "east", "south", "west"]);
    expect(NEIGHBOR_DIRS.map((d) => [d.dx, d.dz])).toEqual([
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ]);
    expect(facingFromDelta(0, -1)).toBe("north");
    expect(facingFromDelta(1, 0)).toBe("east");
    expect(facingFromDelta(0, 1)).toBe("south");
    expect(facingFromDelta(-1, 0)).toBe("west");
    expect(facingFromDelta(1, 1)).toBeNull();
  });
});
