import { beforeAll, describe, expect, it } from "vitest";
import {
  AIR,
  BLOCKS,
  GOLD,
  GLASS_BLUE,
  GLASS_GOLD,
  GLASS_RED,
  GLASS_VIOLET,
  GLASS_WHITE,
  LIMESTONE,
  SLATE,
  STONE_BRICK,
  WORLD_SIZE,
} from "shared";
import { buildCathedralMap, CATHEDRAL_SIZE, type CathedralMap } from "../src/world/cathedral.ts";
import { WorldSim } from "../src/world/world.ts";
import { buildSystemPrompt } from "../src/agent/prompt.ts";

describe("cathedral map (blueprint proof)", () => {
  let map: CathedralMap;
  let sim: WorldSim;

  beforeAll(() => {
    map = buildCathedralMap(1337);
    sim = WorldSim.fromSave({
      seed: map.seed,
      size: map.size,
      rev: 1,
      blocks: map.blocks,
      robots: map.robots,
      player: map.player,
    });
  });

  const at = (designX: number, L: number, designZ: number): number =>
    sim.getBlock(designX, 23 + L, designZ + 18);

  it("is a valid, deterministic 128 x 128 x 160 world", () => {
    expect(map.size).toEqual({ ...CATHEDRAL_SIZE });
    expect(map.size).toEqual({ x: 128, y: 128, z: 160 });
    expect(map.blocks.length).toBe(128 * 128 * 160);
    let badIds = 0;
    for (let i = 0; i < map.blocks.length; i++) {
      if (map.blocks[i] >= BLOCKS.length) badIds++;
    }
    expect(badIds).toBe(0);
    expect(map.stats.placed).toBeGreaterThan(100_000);

    const again = buildCathedralMap(1337);
    expect(Buffer.compare(Buffer.from(again.blocks), Buffer.from(map.blocks))).toBe(0);
  });

  it("teleports the player and robots onto solid ground in front of the west front", () => {
    expect(map.player.x).toBe(64);
    expect(map.player.y).toBe(24);
    expect(map.player.z).toBe(4.5);
    expect(Math.abs(map.player.yaw - Math.PI)).toBeLessThan(1e-9);
    expect(sim.getBlock(64, 23, 4)).not.toBe(AIR);
    expect(sim.getBlock(64, 24, 4)).toBe(AIR);
    expect(map.robots.length).toBe(3);
    for (const r of map.robots) {
      expect(BLOCKS[sim.getBlock(r.x, r.y - 1, r.z)].solid).toBe(true);
      expect(sim.getBlock(r.x, r.y, r.z)).toBe(AIR);
      expect(sim.getBlock(r.x, r.y + 1, r.z)).toBe(AIR);
    }
  });

  it("stands a complete Gothic west front: rose window, Gallery of Kings, portals, twin spires", () => {
    // Great rose window: multicoloured glass in a limestone ring on the central bay
    const counts = new Map<number, number>();
    for (let x = 56; x <= 71; x++) {
      for (let L = 18; L <= 32; L++) {
        const id = at(x, L, 30);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    expect(counts.get(GLASS_BLUE) ?? 0).toBeGreaterThan(20);
    expect(counts.get(GLASS_RED) ?? 0).toBeGreaterThan(12);
    expect(counts.get(GLASS_GOLD) ?? 0).toBeGreaterThan(4);
    expect(counts.get(GLASS_VIOLET) ?? 0).toBeGreaterThan(0);
    expect(counts.get(GLASS_WHITE) ?? 0).toBeGreaterThan(0);
    expect(counts.get(LIMESTONE) ?? 0).toBeGreaterThan(20);
    // the rose screen is 2 blocks thick and open behind, so it reads from the narthex too
    expect(BLOCKS[at(64, 25, 30)].solid).toBe(true);
    expect(at(61, 25, 32)).toBe(AIR);

    // Gallery of Kings: projecting cornice ledges + statue row in front of the facade
    expect(at(64, 14, 29)).toBe(LIMESTONE);
    expect(at(64, 17, 29)).toBe(LIMESTONE);
    expect(at(57, 15, 29)).toBe(LIMESTONE);
    expect(at(57, 16, 29)).toBe(LIMESTONE);

    // All three west portals are open at walking height
    for (const [x, z] of [
      [63, 30],
      [64, 31],
      [48, 30],
      [48, 31],
      [79, 30],
      [79, 31],
    ]) {
      expect(at(x, 1, z)).toBe(AIR);
      expect(at(x, 4, z)).toBe(AIR);
    }
    // ...and framed by dressed-stone archivolts
    expect(at(60, 1, 30)).toBe(LIMESTONE);

    // Twin towers: both spires + gold crosses rise ~85 blocks above the floor
    const topY = (x: number, z: number): number => {
      for (let y = 127; y >= 0; y--) {
        if (sim.getBlock(x, y, z) !== AIR) return y;
      }
      return -1;
    };
    expect(topY(49, 37 + 18)).toBeGreaterThanOrEqual(23 + 84);
    expect(topY(79, 37 + 18)).toBeGreaterThanOrEqual(23 + 84);
    expect(sim.getBlock(49, 23 + 84, 37 + 18)).toBe(GOLD);
    expect(sim.getBlock(79, 23 + 84, 37 + 18)).toBe(GOLD);
    // corner pinnacles cap the tower parapets
    expect(at(42, 62, 30)).toBe(GOLD);
  });

  it("builds the nave elevation: arcade, triforium, clerestory glass, ribbed vault, high roof", () => {
    // bay 1 spans design z 46..51 between piers at 44..45 and 52..53
    expect(at(56, 1, 46)).toBe(AIR); // arcade opening
    expect(at(56, 6, 46)).toBe(AIR);
    expect(at(56, 12, 46)).toBe(AIR); // springing column of the pointed arch
    expect(at(56, 13, 46)).toBe(LIMESTONE); // voussoir ring above it
    expect(at(56, 14, 48)).toBe(AIR); // crown of the opening (centre of the bay)
    expect(at(56, 15, 48)).toBe(LIMESTONE); // voussoir ring above the crown
    expect(at(57, 15, 48)).toBe(LIMESTONE); // triforium string course
    expect(at(57, 16, 48)).toBe(AIR); // blind-arcade niche on the nave face
    // clerestory window glazing at L=22: two 2-light lancets flanking a stone mullion
    for (const z of [46, 47, 50, 51]) expect(at(56, 22, z)).toBeGreaterThanOrEqual(GLASS_BLUE);
    expect(at(56, 22, 48)).toBe(LIMESTONE);
    expect(at(56, 22, 49)).toBe(LIMESTONE);
    // vault crown 38 levels up (masonry web + limestone diagonal ribs meeting at the bay centre),
    // roof ridge at 45, slate above the vault
    expect(at(64, 38, 46)).toBe(STONE_BRICK);
    expect(at(63, 38, 49)).toBe(LIMESTONE); // diagonal ribs crossing
    expect(at(64, 45, 48)).toBe(SLATE);
    // gold ridge cresting
    expect(at(64, 46, 48)).toBe(GOLD);
    // aisle: tall outer wall, stained lancet, lean-to slate roof between the walls
    expect(at(48, 16, 48)).toBe(LIMESTONE);
    expect(at(48, 6, 47)).toBeGreaterThanOrEqual(GLASS_BLUE);
    expect(at(52, 17, 48)).toBe(SLATE);
    // flying buttress: pier outside the aisle + limestone flyer arching to the clerestory wall
    expect(at(46, 10, 44)).toBe(STONE_BRICK);
    expect(at(46, 33, 44)).toBe(GOLD); // buttress pinnacle finial
    expect(at(50, 25, 44)).toBe(LIMESTONE); // flyer
    expect(at(56, 27, 44)).toBe(LIMESTONE); // flyer head on the clerestory wall
  });

  it("crosses nave and transepts under a flèche with rose windows and portals at both ends", () => {
    // crossing flèche: spire tip + gold cross at ~102 m above the floor
    let top = -1;
    for (let y = 127; y >= 0; y--) {
      if (sim.getBlock(63, y, 83 + 18) !== AIR) {
        top = y;
        break;
      }
    }
    expect(top).toBe(23 + 102);
    expect(sim.getBlock(63, top, 83 + 18)).toBe(GOLD);
    // bell suspended in the lantern
    expect(at(63, 51, 82)).toBe(GOLD);
    // four corner pinnacles with gold finials
    expect(at(58, 59, 77)).toBe(GOLD);
    expect(at(70, 59, 89)).toBe(GOLD);

    // transept roofs run east-west; gables and gold crosses at both ends
    expect(at(64, 45, 82)).toBe(SLATE); // transept ridge
    expect(at(34, 44, 82)).toBe(STONE_BRICK); // gable
    expect(at(34, 47, 82)).toBe(GOLD); // gable cross
    expect(at(93, 47, 82)).toBe(GOLD);
    // rose windows on both end walls
    let roseGlass = 0;
    for (let z = 77; z <= 88; z++) {
      for (let L = 20; L <= 30; L++) {
        if (at(34, L, z) >= GLASS_BLUE) roseGlass++;
        if (at(93, L, z) >= GLASS_BLUE) roseGlass++;
      }
    }
    expect(roseGlass).toBeGreaterThan(40);
    // portals through the end walls
    expect(at(34, 1, 82)).toBe(AIR);
    expect(at(35, 1, 82)).toBe(AIR);
    expect(at(92, 1, 83)).toBe(AIR);
    expect(at(93, 1, 83)).toBe(AIR);
    // the aisles stop at the transept walls (no wall crossing the arms)
    expect(at(48, 3, 86)).toBe(AIR);
    expect(at(79, 3, 86)).toBe(AIR);
  });

  it("ends in a choir with an ambulatory, five radiating chapels, sanctuary and rood cross", () => {
    // apse choir wall ring: arcade opening at the east sector, glass above
    expect(at(64, 2, 106)).toBe(AIR); // arcade opening through the ring (r ~ 6.5)
    expect(at(64, 24, 107)).toBeGreaterThanOrEqual(GLASS_BLUE);
    // ambulatory roof + chapels: the central chapel sits at design (64, 116.8)
    expect(at(64, 2, 116)).toBe(AIR); // chapel interior
    expect(at(64, 6, 119)).toBeGreaterThanOrEqual(GLASS_BLUE); // outward lancet
    expect(at(64, 15, 116)).toBe(SLATE); // half-dome roof
    // sanctuary steps, gold altar, tall golden rood cross
    expect(at(64, 1, 101)).toBe(LIMESTONE);
    expect(at(64, 2, 101)).toBe(LIMESTONE);
    expect(at(63, 3, 101)).toBe(LIMESTONE);
    expect(at(63, 4, 101)).toBe(GOLD);
    expect(at(63, 12, 104)).toBe(GOLD);
    // radial buttresses with slate pinnacles and gold finials (pier at +18 degrees)
    expect(at(69, 10, 117)).toBe(STONE_BRICK);
    expect(at(69, 30, 117)).toBe(SLATE);
    expect(at(69, 32, 117)).toBe(GOLD);
  });

  it("is fully walkable from the parvis to the sanctuary, aisles, transepts, towers and chapels", () => {
    // BFS over standing cells: |Δy| step-up <= 1, any drop allowed (WorldSim.standableY)
    const startX = 64;
    const startZ = 6;
    const startY = sim.standableY(startX, startZ);
    expect(startY).toBe(24);
    const seen = new Set<string>([`${startX},${startY},${startZ}`]);
    const queue: Array<[number, number, number]> = [[startX, startY, startZ]];
    while (queue.length > 0) {
      const [x, y, z] = queue.shift()!;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as Array<[number, number]>) {
        const nx = x + dx;
        const nz = z + dz;
        if (nx < 0 || nx >= map.size.x || nz < 0 || nz >= map.size.z) continue;
        const ny = sim.standableY(nx, nz);
        if (ny < 0 || ny - y > 1) continue;
        const key = `${nx},${ny},${nz}`;
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push([nx, ny, nz]);
      }
    }
    const reachable = (x: number, z: number): boolean => {
      const y = sim.standableY(x, z);
      return seen.has(`${x},${y},${z}`);
    };
    // map z = design z + 18
    const targets: Array<[string, number, number]> = [
      ["parvis", 64, 30],
      ["narthex", 64, 56],
      ["nave", 64, 78],
      ["crossing", 64, 101],
      ["choir", 64, 112],
      ["sanctuary", 64, 117],
      ["apse behind rood", 60, 122],
      ["north aisle", 52, 80],
      ["south aisle", 74, 80],
      ["north tower room", 48, 55],
      ["south tower room", 79, 55],
      ["transept arm W", 45, 101],
      ["transept arm E", 82, 101],
      ["transept portal W (outside)", 45, 90],
      ["transept portal E (outside)", 82, 112],
      ["ambulatory", 52, 122],
      ["central chapel", 64, 134],
    ];
    for (const [label, x, z] of targets) {
      expect(reachable(x, z), `${label} should be reachable`).toBe(true);
    }
  });

  it("has no open-to-sky gaps over any interior walk cell", () => {
    const inBuilding = (x: number, z: number): boolean => {
      if (z >= 48 && z <= 61 && x >= 44 && x <= 83) return true; // west block
      if (z >= 62 && z <= 93 && x >= 50 && x <= 77) return true; // nave + aisles
      if (z >= 94 && z <= 107 && x >= 36 && x <= 91) return true; // transept
      if (z >= 108 && z <= 117 && x >= 50 && x <= 77) return true; // choir + aisles
      if (z >= 118 && z <= 138) {
        const r = Math.hypot(x + 0.5 - 64, z + 0.5 - 118);
        if (r < 16) return true; // apse ring + ambulatory
      }
      return false;
    };
    const holes: string[] = [];
    for (let z = 0; z < map.size.z; z++) {
      for (let x = 0; x < map.size.x; x++) {
        if (!inBuilding(x, z)) continue;
        if (sim.getBlock(x, 24, z) !== AIR || sim.getBlock(x, 25, z) !== AIR) continue;
        let roofed = false;
        for (let y = 26; y < map.size.y; y++) {
          if (sim.getBlock(x, y, z) !== AIR) {
            roofed = true;
            break;
          }
        }
        if (!roofed) holes.push(`${x},${z}`);
      }
    }
    expect(holes).toEqual([]);
  });

  it("exposes the new architectural blocks and reports the actual world size to robots", () => {
    const names = ["stone_brick", "limestone", "slate", "gold", "glass_blue", "glass_red", "glass_gold", "glass_violet", "glass_green", "glass_white"];
    for (const name of names) {
      const def = BLOCKS.find((b) => b.name === name);
      expect(def, name).toBeDefined();
      expect(def?.placeable).toBe(true);
    }
    // observation letters stay unique across every block
    const letters = BLOCKS.map((b) => b.letter);
    expect(new Set(letters).size).toBe(letters.length);
    // prompt generated for the cathedral world states its real dimensions
    expect(buildSystemPrompt(map.size)).toContain("128 x 128 x 160 cells");
    expect(buildSystemPrompt()).toContain(`${WORLD_SIZE.x} x ${WORLD_SIZE.y} x ${WORLD_SIZE.z} cells`);
  });
});
