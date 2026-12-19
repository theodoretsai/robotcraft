import { describe, it, expect } from "vitest";
import { AIR, BEDROCK, DIRT, GRASS, LEAVES, LOG, SAND, STONE } from "shared";
import type { Facing, Inventory, PlayerInfo, RobotInfo, SaveData } from "shared";
import { WorldSim } from "../src/world/world.ts";
import { clampObserveRadius } from "../src/world/observation.ts";
import { standingY } from "../src/world/pathfind.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Size = { x: number; y: number; z: number };

interface ObsOpts {
  size?: Size;
  groundY?: number;
  robots?: RobotInfo[];
  player?: Partial<PlayerInfo>;
  edit?: (set: (x: number, y: number, z: number, id: number) => void) => void;
}

function makeRobot(
  id: string,
  name: string,
  x: number,
  y: number,
  z: number,
  facing: Facing = "west",
  inventory: Inventory = {},
): RobotInfo {
  return { id, name, color: "#ffffff", x, y, z, facing, inventory };
}

function makeObsWorld(opts: ObsOpts = {}): WorldSim {
  const size = opts.size ?? { x: 16, y: 16, z: 16 };
  const groundY = opts.groundY ?? 4;
  const blocks = new Uint8Array(size.x * size.y * size.z);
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
  opts.edit?.(set);
  const basePlayer: PlayerInfo = {
    name: "Alex",
    x: 15.5,
    y: groundY + 1,
    z: 15.5,
    yaw: 0,
    pitch: 0,
    inventory: {},
  };
  const player: PlayerInfo = {
    ...basePlayer,
    ...opts.player,
    inventory: { ...(opts.player?.inventory ?? {}) },
  };
  const robots = opts.robots ?? [makeRobot("robot_1", "Rusty", 8, groundY + 1, 8, "west", {})];
  const save: SaveData = { seed: 0, size, rev: 0, blocks, robots, player };
  return WorldSim.fromSave(save);
}

const robot1 = { kind: "robot", id: "robot_1" } as const;

// ---------------------------------------------------------------------------
// Full observation format
// ---------------------------------------------------------------------------

describe("observeText full format", () => {
  function buildFullWorld(): WorldSim {
    return makeObsWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 8, 5, 8, "west", { log: 3, planks: 4, wood_pickaxe: 1 }),
        makeRobot("robot_2", "Bolt", 10, 5, 8, "west", {}),
        makeRobot("robot_3", "Pip", 1, 5, 1, "north", {}),
      ],
      player: { name: "Alex", x: 6.5, y: 5, z: 7.5 },
      edit: (set) => {
        // (7,7): dirt surface at y=3 -> D@3
        set(7, 4, 7, AIR);
        set(7, 3, 7, DIRT);
        // (8,9): sand column at y=5 -> N@5
        set(8, 5, 9, SAND);
        // (10,6): tall stone at y=11 -> S@11
        set(10, 11, 6, STONE);
        // Small tree at (9,9): two logs with leaves overhead -> L@6*; one leaf also
        // hangs over the grass column (10,9) -> G@4*.
        set(9, 5, 9, LOG);
        set(9, 6, 9, LOG);
        set(9, 7, 9, LEAVES);
        set(9, 8, 9, LEAVES);
        set(10, 8, 9, LEAVES);
      },
    });
  }

  it("renders header, sorted inventory, aligned grid, legend, note, robots and players exactly", () => {
    const world = buildFullWorld();
    const expected = [
      "SELF robot_1 @ (8, 5, 8) facing west(-x) | tool_tier: 1 (wood_pickaxe)",
      "INVENTORY: planks x4, log x3, wood_pickaxe x1",
      "SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 2:",
      "          x=6    x=7    x=8    x=9    x=10",
      "  z=6     G@4    G@4    G@4    G@4    S@11",
      "  z=7     G@4    D@3    G@4    G@4    G@4",
      "  z=8     G@4    G@4    @4     G@4    G@4",
      "  z=9     G@4    G@4    N@5    L@6*   G@4*",
      "  z=10    G@4    G@4    G@4    G@4    G@4",
      "LEGEND: S=stone D=dirt G=grass N=sand L=log",
      "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).",
      "ROBOTS: Bolt @ (10, 5, 8)",
      "PLAYERS: Alex @ (6, 5, 7), 2 blocks away",
    ].join("\n");
    expect(world.observeText("robot_1", 2)).toBe(expected);
  });

  it("aligns every column of the grid with the x header at fixed-width positions", () => {
    const world = buildFullWorld();
    const lines = world.observeText("robot_1", 2).split("\n");
    const header = lines[3];
    const rowZ6 = lines[4];
    const rowZ8 = lines[6]; // lines: 4=z6, 5=z7, 6=z8, 7=z9
    const rowZ9 = lines[7];
    const headerStarts = [10, 17, 24, 31, 38];
    const headerTokens = ["x=6", "x=7", "x=8", "x=9", "x=10"];
    headerTokens.forEach((tok, i) => expect(header.indexOf(tok)).toBe(headerStarts[i]));

    const checkRow = (row: string, tokens: string[]): void => {
      let from = 0;
      tokens.forEach((tok, i) => {
        const idx = row.indexOf(tok, from);
        expect(idx).toBe(headerStarts[i]);
        from = idx + tok.length;
      });
    };

    checkRow(rowZ6, ["G@4", "G@4", "G@4", "G@4", "S@11"]);
    checkRow(rowZ8, ["G@4", "G@4", "@4", "G@4", "G@4"]);
    checkRow(rowZ9, ["G@4", "G@4", "N@5", "L@6*", "G@4*"]);
  });

  it("handles multi-digit coordinates and heights (with stars) without losing alignment", () => {
    // x in 6..10 (two-digit), z around 100 (three-digit row labels).
    const world = makeObsWorld({
      size: { x: 16, y: 8, z: 128 },
      robots: [makeRobot("robot_1", "Rusty", 8, 5, 100, "south", {})],
      player: { x: 15.5, y: 5, z: 127.5 },
      edit: (set) => {
        // (10,98): stone at y=6 with leaves above at y=7 -> S@6*
        set(10, 6, 98, STONE);
        set(10, 7, 98, LEAVES);
      },
    });
    const text = world.observeText("robot_1", 2);
    const lines = text.split("\n");
    expect(lines[0]).toBe("SELF robot_1 @ (8, 5, 100) facing south(+z) | tool_tier: 0 (bare hands)");
    expect(lines[2]).toBe("SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 2:");
    expect(lines[3]).toBe("          x=6    x=7    x=8    x=9    x=10");
    expect(lines[4]).toBe("  z=98    G@4    G@4    G@4    G@4    S@6*");
    expect(lines[5]).toBe("  z=99    G@4    G@4    G@4    G@4    G@4");
    expect(lines[6]).toBe("  z=100   G@4    G@4    @4     G@4    G@4");
    expect(lines[7]).toBe("  z=101   G@4    G@4    G@4    G@4    G@4");
    expect(lines[8]).toBe("  z=102   G@4    G@4    G@4    G@4    G@4");
    expect(lines[9]).toBe("LEGEND: S=stone G=grass");
    expect(lines[10]).toBe(
      "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).",
    );
  });
});

// ---------------------------------------------------------------------------
// Header, inventory, legend
// ---------------------------------------------------------------------------

describe("observeText header, inventory and legend", () => {
  it("shows bare hands and (none) for an empty inventory", () => {
    const world = makeObsWorld();
    const lines = world.observeText("robot_1", 1).split("\n");
    expect(lines[0]).toBe("SELF robot_1 @ (8, 5, 8) facing west(-x) | tool_tier: 0 (bare hands)");
    expect(lines[1]).toBe("INVENTORY: (none)");
  });

  it("shows the highest tool tier and tool name in the header", () => {
    const world = makeObsWorld({
      robots: [makeRobot("robot_1", "Rusty", 8, 5, 8, "east", { stone_pickaxe: 1, wood_pickaxe: 2 })],
    });
    expect(world.observeText("robot_1", 1).split("\n")[0]).toContain("| tool_tier: 2 (stone_pickaxe)");
  });

  it("sorts inventory items by count descending, then by name", () => {
    const world = makeObsWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 8, 5, 8, "west", {
          log: 2,
          planks: 2,
          stick: 5,
          dirt: 1,
          wood_pickaxe: 1,
        }),
      ],
    });
    const lines = world.observeText("robot_1", 1).split("\n");
    expect(lines[1]).toBe("INVENTORY: stick x5, log x2, planks x2, dirt x1, wood_pickaxe x1");
  });

  it("lists only present non-leaf legend letters in block-id order and excludes the own @ cell", () => {
    // Flat grass world: only G is present, and no NOTE line without leaves.
    const flat = makeObsWorld();
    const flatText = flat.observeText("robot_1", 1);
    expect(flatText).toContain("LEGEND: G=grass");
    expect(flatText).not.toContain("NOTE:");

    // Robot standing on a sand column: the own cell renders as @4, so sand is not in the legend.
    const sandy = makeObsWorld({
      edit: (set) => set(8, 4, 8, SAND),
    });
    const sandyText = sandy.observeText("robot_1", 1);
    expect(sandyText).toContain("  z=8     G@4    @4     G@4");
    expect(sandyText).toContain("LEGEND: G=grass");
    expect(sandyText).not.toContain("N=sand");

    // Block-id order: stone(2), dirt(3), grass(4), sand(5), log(6); leaves never appear in the legend.
    const mixed = makeObsWorld({
      edit: (set) => {
        set(7, 4, 8, AIR);
        set(7, 3, 8, DIRT); // D@3
        set(9, 5, 8, SAND); // N@5
        set(8, 10, 7, STONE); // S@10
        set(7, 6, 9, LOG); // L@6
      },
    });
    const mixedText = mixed.observeText("robot_1", 2);
    expect(mixedText).toContain("LEGEND: S=stone D=dirt G=grass N=sand L=log");
    expect(mixedText).not.toContain("NOTE:");
  });

  it("marks columns with leaves overhead using * and adds the NOTE line after LEGEND", () => {
    const note =
      "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).";

    // Floating leaves over flat grass: the ground still shows as G@4*, and V is not in the legend.
    const leafy = makeObsWorld({
      edit: (set) => {
        set(9, 12, 9, LEAVES);
      },
    });
    const text = leafy.observeText("robot_1", 2);
    const lines = text.split("\n");
    expect(lines).toContain("  z=9     G@4    G@4    G@4    G@4*   G@4");
    expect(lines).toContain("LEGEND: G=grass");
    expect(text).not.toContain("V=leaves");
    const legendIdx = lines.findIndex((l) => l.startsWith("LEGEND:"));
    expect(lines[legendIdx + 1]).toBe(note);
    expect(lines[legendIdx + 2]).toMatch(/^ROBOTS: /);

    // The robot's own column under leaves renders as @4* (same non-leaf top, plus star).
    const ownLeafy = makeObsWorld({
      edit: (set) => {
        set(8, 9, 8, LEAVES);
        set(8, 10, 8, LEAVES);
      },
    });
    const ownText = ownLeafy.observeText("robot_1", 2);
    expect(ownText).toContain("  z=8     G@4    G@4    @4*    G@4    G@4");
    expect(ownText).toContain(note);

    // A column that contains nothing but leaves shows V@<topLeafY>* (and V still stays out of the legend).
    const onlyLeaves = makeObsWorld({
      edit: (set) => {
        for (let y = 0; y < 16; y++) set(9, y, 9, AIR);
        set(9, 6, 9, LEAVES);
        set(9, 8, 9, LEAVES);
      },
    });
    const onlyText = onlyLeaves.observeText("robot_1", 2);
    expect(onlyText).toContain("  z=9     G@4    G@4    G@4    V@8*   G@4");
    expect(onlyText).toContain("LEGEND: G=grass");
    expect(onlyText).not.toContain("V=leaves");
    expect(onlyText).toContain(note);

    // A trunk with leaves overhead shows the log (L@y*) rather than the canopy (V@y).
    const trunk = makeObsWorld({
      edit: (set) => {
        set(9, 5, 9, LOG);
        set(9, 6, 9, LOG);
        set(9, 7, 9, LEAVES);
        set(9, 8, 9, LEAVES);
      },
    });
    const trunkText = trunk.observeText("robot_1", 2);
    expect(trunkText).toContain("  z=9     G@4    G@4    G@4    L@6*   G@4");
    expect(trunkText).toContain("LEGEND: G=grass L=log");
    expect(trunkText).toContain(note);
  });
});

// ---------------------------------------------------------------------------
// Robots and players lines
// ---------------------------------------------------------------------------

describe("observeText nearby actors", () => {
  it("lists other robots within RADIUS 6 (Chebyshev) using their names, and (none) otherwise", () => {
    const none = makeObsWorld({
      robots: [makeRobot("robot_1", "Rusty", 8, 5, 8), makeRobot("robot_2", "Bolt", 15, 5, 8)],
    });
    // Chebyshev column distance 7 -> not reported.
    expect(none.observeText("robot_1", 1)).toContain("ROBOTS: (none)");

    const boundary = makeObsWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 8, 5, 8),
        makeRobot("robot_2", "Bolt", 14, 5, 8), // distance 6 -> reported
        makeRobot("robot_3", "Pip", 15, 5, 8), // distance 7 -> hidden
      ],
    });
    const text = boundary.observeText("robot_1", 1);
    expect(text).toContain("ROBOTS: Bolt @ (14, 5, 8)");
    expect(text).not.toContain("Pip");

    const multiple = makeObsWorld({
      robots: [
        makeRobot("robot_1", "Rusty", 8, 5, 8),
        makeRobot("robot_2", "Bolt", 9, 5, 8),
        makeRobot("robot_3", "Pip", 7, 5, 8),
      ],
    });
    expect(multiple.observeText("robot_1", 1)).toContain("ROBOTS: Bolt @ (9, 5, 8), Pip @ (7, 5, 8)");
  });

  it("lists the player when within RADIUS 6 with floored position and rounded distance", () => {
    // Same column.
    const same = makeObsWorld({
      player: { x: 8.5, y: 5, z: 8.5 },
    });
    expect(same.observeText("robot_1", 1)).toContain("PLAYERS: Alex @ (8, 5, 8), 0 blocks away");

    // Diagonal neighbor column: dx=2, dz=1 -> round(hypot(2,1)) = 2.
    const diag = makeObsWorld({
      player: { x: 6.5, y: 5, z: 7.5 },
    });
    expect(diag.observeText("robot_1", 1)).toContain("PLAYERS: Alex @ (6, 5, 7), 2 blocks away");

    // Fractional position/height is floored; distance 3-4-... dx=3, dz=2 -> hypot 3.61 -> 4.
    const frac = makeObsWorld({
      player: { name: "Sam", x: 5.9, y: 6.2, z: 6.1 },
    });
    expect(frac.observeText("robot_1", 1)).toContain("PLAYERS: Sam @ (5, 6, 6), 4 blocks away");

    // Exactly Chebyshev 6 -> shown; Chebyshev 7 -> (none).
    const edgeIn = makeObsWorld({
      player: { x: 14.5, y: 5, z: 8.5 },
    });
    expect(edgeIn.observeText("robot_1", 1)).toContain("PLAYERS: Alex @ (14, 5, 8), 6 blocks away");
    const edgeOut = makeObsWorld({
      player: { x: 15.5, y: 5, z: 8.5 },
    });
    expect(edgeOut.observeText("robot_1", 1)).toContain("PLAYERS: (none)");
  });
});

// ---------------------------------------------------------------------------
// Radius clamping and world-bounds clamping
// ---------------------------------------------------------------------------

describe("observeText radius clamping and bounds", () => {
  it("clamps the radius to 1..OBSERVE_MAX_RADIUS and defaults non-finite input to 2", () => {
    expect(clampObserveRadius(0)).toBe(1);
    expect(clampObserveRadius(-5)).toBe(1);
    expect(clampObserveRadius(1)).toBe(1);
    expect(clampObserveRadius(2.9)).toBe(2);
    expect(clampObserveRadius(4)).toBe(4);
    expect(clampObserveRadius(99)).toBe(4);
    expect(clampObserveRadius(NaN)).toBe(2);
    expect(clampObserveRadius(Infinity)).toBe(4); // non-finite -> default? see below

    const world = makeObsWorld();
    expect(world.observeText("robot_1", 0)).toBe(world.observeText("robot_1", 1));
    expect(world.observeText("robot_1", -3)).toBe(world.observeText("robot_1", 1));
    expect(world.observeText("robot_1", 99)).toBe(world.observeText("robot_1", 4));
    expect(world.observeText("robot_1", 2.9)).toBe(world.observeText("robot_1", 2));
    expect(world.observeText("robot_1", NaN)).toBe(world.observeText("robot_1", 2));
  });

  it("renders the expected grid size for clamped radii", () => {
    const world = makeObsWorld();
    const r1 = world.observeText("robot_1", 0).split("\n");
    expect(r1[2]).toBe("SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 1:");
    expect(r1[3]).toBe("          x=7    x=8    x=9");
    expect(r1).toHaveLength(10); // 3 header lines + col header + 3 rows + legend + robots + players
    expect(r1.slice(4, 7)).toEqual([
      "  z=7     G@4    G@4    G@4",
      "  z=8     G@4    @4     G@4",
      "  z=9     G@4    G@4    G@4",
    ]);

    const r4 = world.observeText("robot_1", 99).split("\n");
    expect(r4[2]).toBe("SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 4:");
    expect(r4[3]).toBe("          x=4    x=5    x=6    x=7    x=8    x=9    x=10   x=11   x=12");
    expect(r4).toHaveLength(16); // 3 header + col header + 9 rows + 3 footer
    expect(r4[4]).toBe("  z=4     G@4    G@4    G@4    G@4    G@4    G@4    G@4    G@4    G@4");
    expect(r4[12]).toBe("  z=12    G@4    G@4    G@4    G@4    G@4    G@4    G@4    G@4    G@4");
    expect(world.observeText("robot_1", 99)).not.toContain("--");
  });

  it("renders out-of-bounds columns as -- on all world edges", () => {
    // Top-left corner: robot at (0, 5, 0), radius 1.
    const topLeft = makeObsWorld({
      robots: [makeRobot("robot_1", "Rusty", 0, 5, 0, "north", {})],
      player: { x: 15.5, y: 5, z: 15.5 },
    });
    const expected = [
      "SELF robot_1 @ (0, 5, 0) facing north(-z) | tool_tier: 0 (bare hands)",
      "INVENTORY: (none)",
      "SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 1:",
      "          x=-1   x=0    x=1",
      "  z=-1    --     --     --",
      "  z=0     --     @4     G@4",
      "  z=1     --     G@4    G@4",
      "LEGEND: G=grass",
      "ROBOTS: (none)",
      "PLAYERS: (none)",
    ].join("\n");
    expect(topLeft.observeText("robot_1", 1)).toBe(expected);

    // Bottom-right corner: robot at (15, 5, 15), radius 1.
    const bottomRight = makeObsWorld({
      robots: [makeRobot("robot_1", "Rusty", 15, 5, 15, "south", {})],
      player: { x: 0.5, y: 5, z: 0.5 },
    });
    const br = bottomRight.observeText("robot_1", 1).split("\n");
    expect(br[3]).toBe("          x=14   x=15   x=16");
    expect(br[4]).toBe("  z=14    G@4    G@4    --");
    expect(br[5]).toBe("  z=15    G@4    @4     --");
    expect(br[6]).toBe("  z=16    --     --     --");
    expect(br[7]).toBe("LEGEND: G=grass");
  });

  it("clamps to radius 4 even at a world corner (all out-of-bounds cells are --)", () => {
    const world = makeObsWorld({
      robots: [makeRobot("robot_1", "Rusty", 0, 5, 0, "north", {})],
      player: { x: 15.5, y: 5, z: 15.5 },
    });
    const lines = world.observeText("robot_1", 10).split("\n");
    expect(lines[2]).toBe("SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 4:");
    expect(lines).toHaveLength(16);
    // Header still lists negative coordinates.
    expect(lines[3]).toBe(
      "          x=-4   x=-3   x=-2   x=-1   x=0    x=1    x=2    x=3    x=4",
    );
    // Row z=-4 is fully out of bounds.
    expect(lines[4]).toBe("  z=-4    --     --     --     --     --     --     --     --     --");
    // Row z=0: four out-of-bounds columns, own cell, then four grass columns.
    expect(lines[8]).toBe("  z=0     --     --     --     --     @4     G@4    G@4    G@4    G@4");
    // Row z=4: negative x columns are still out of bounds; x=0..4 are in bounds.
    expect(lines[12]).toBe("  z=4     --     --     --     --     G@4    G@4    G@4    G@4    G@4");
  });

  it("throws for an unknown robot", () => {
    const world = makeObsWorld();
    expect(() => world.observeText("nope", 2)).toThrow(/Unknown robot/);
    expect(world.getRobot("nope")).toBeUndefined();
    expect(robot1.id).toBe("robot_1");
  });
});

describe("observeText on a generated world (real tree)", () => {
  it("shows trunks as L@y* and ground beneath the canopy as G@y*, with the NOTE line", () => {
    const base = WorldSim.createNew(1337);
    const save = base.serialize();
    const { x: sx, y: sy, z: sz } = save.size;
    const inBounds = (x: number, y: number, z: number): boolean =>
      x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz;
    const at = (x: number, y: number, z: number): number =>
      inBounds(x, y, z) ? save.blocks[x + sx * (z + sz * y)] : AIR;
    const worldLike = { size: save.size, getBlock: at };

    // Find a tree trunk whose east neighbor is a ground column beneath the canopy.
    let spot: { tx: number; tz: number; rx: number; rz: number; stand: number; topNonLeaf: number } | null = null;
    for (let z = 1; z < sz - 2 && !spot; z++) {
      for (let x = 1; x < sx - 2 && !spot; x++) {
        for (let y = 1; y < sy; y++) {
          if (at(x, y, z) !== LOG || at(x, y - 1, z) !== GRASS) continue;
          const rx = x + 1;
          const rz = z;
          const stand = standingY(worldLike, rx, rz);
          if (stand < 0) break;
          // Leaves overhead in the neighbor column?
          let leafAbove = false;
          for (let ly = stand + 1; ly < sy; ly++) {
            if (at(rx, ly, rz) === LEAVES) {
              leafAbove = true;
              break;
            }
          }
          // Topmost non-leaf block in the trunk column (should be a log).
          let topNonLeaf = -1;
          for (let ly = sy - 1; ly >= 0; ly--) {
            const id = at(x, ly, z);
            if (id !== AIR && id !== LEAVES) {
              topNonLeaf = ly;
              break;
            }
          }
          if (leafAbove && topNonLeaf >= 0 && at(x, topNonLeaf, z) === LOG) {
            spot = { tx: x, tz: z, rx, rz, stand, topNonLeaf };
          }
          break;
        }
      }
    }
    expect(spot).not.toBeNull();
    const s = spot!;

    // Reposition robot_1 to the ground column next to the trunk (under the leaves).
    save.robots = save.robots.map((r) =>
      r.id === "robot_1" ? { ...r, x: s.rx, y: s.stand, z: s.rz, facing: "west" as Facing, inventory: {} } : r,
    );
    const world = WorldSim.fromSave(save);
    const text = world.observeText("robot_1", 2);
    const lines = text.split("\n");

    expect(lines[2]).toBe(
      "SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 2:",
    );
    // Ground beneath the leaves is visible at ground level (top block y = stand - 1) and
    // starred; the trunk shows as L@y*.
    expect(text).toMatch(new RegExp(`G@${s.stand - 1}\\*`));
    expect(text).toContain(`L@${s.topNonLeaf}*`);
    // Own column is under the canopy: @<topNonLeafY>* (also at ground level).
    expect(text).toMatch(new RegExp(`@${s.stand - 1}\\*`));
    // Generated worlds always have a non-leaf block in every column, so no bare V@ cells appear.
    expect(text).not.toContain("V@");
    expect(text).not.toContain("V=leaves");
    const legendIndex = lines.findIndex((l) => l.startsWith("LEGEND: "));
    expect(legendIndex).toBeGreaterThan(0);
    expect(lines[legendIndex]).toContain("G=grass");
    expect(lines[legendIndex]).toContain("L=log");
    expect(lines[legendIndex]).not.toContain("V=leaves");
    expect(lines[legendIndex + 1]).toBe(
      "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).",
    );
  });
});
