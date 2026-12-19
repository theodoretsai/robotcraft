/**
 * "Cathedral of the Block" — a full Gothic cathedral blueprint for RobotCraft.
 *
 * This module is the proof-by-construction that a design held in one place (a
 * blueprint: plan, elevations, sections, ornament) produces architecture that
 * local, myopic builders cannot. It generates a complete 128 x 128 x 128 map:
 * a hilltop limestone Gothic cathedral at real-world scale (1 block = 1 metre),
 * with a twin-towered west front, great rose window, Gallery of Kings, nave
 * with arcade / triforium / clerestory / ribbed vault, flying buttresses,
 * transept with rose windows and portals, choir + ambulatory + radiating
 * chapels, a crossing flèche with bell, and twin spires (~75 m).
 *
 * Plan (z grows west -> east, x mirrored about the continuous axis x = 64):
 *
 *   z=30..43   west front: towers x 42..55 / 72..85, central bay x 56..71
 *   z=34..43   narthex (x 56..71) beneath the façade
 *   z=44..75   nave: 4 bays of 8 m; vessel x 58..69, aisles 50..55 / 72..77
 *   z=76..89   transept + crossing (arms x 34..93, interior z 78..87)
 *   z=90..99   straight choir bay (same section as the nave)
 *   z>=100     apse: semicircle centred (64, 100): choir wall r 6..8,
 *              ambulatory r 8..14, outer wall r 14..16, 5 radiating chapels
 *
 * Levels L are metres above the plateau top (block y = G + L, G = 23):
 *   L=0 floor   arcade 1..14   triforium 15..18   clerestory 20..30
 *   vault springing 30, crown 38   eaves 37   ridge 45   tower top 50
 *   spire tips: towers 70, crossing flèche 95, crosses to ~102
 *
 * Everything is deterministic: no Math.random, no Date, derived only from the
 * seed passed to generateTerrain().
 */
import {
  AIR,
  COBBLESTONE,
  DIRT,
  GLASS_BLUE,
  GLASS_GOLD,
  GLASS_RED,
  GLASS_VIOLET,
  GLASS_WHITE,
  GOLD,
  GRASS,
  LEAVES,
  LIMESTONE,
  LOG,
  PLAYER_NAME,
  ROBOT_DEFS,
  SLATE,
  STONE,
  STONE_BRICK,
} from "shared";
import type { Facing, PlayerInfo, RobotDef, RobotInfo } from "shared";
import { BLOCKS } from "shared";
import { generateTerrain } from "./terrain.ts";

// ---------------------------------------------------------------------------
// World frame
// ---------------------------------------------------------------------------

export const CATHEDRAL_SIZE = { x: 128, y: 128, z: 160 } as const;
const SX = CATHEDRAL_SIZE.x;
const SY = CATHEDRAL_SIZE.y;
const SZ = CATHEDRAL_SIZE.z;

/**
 * The blueprint below is authored in "design coordinates" where z=30 is the
 * west front and the apse ends at z~120. Every write goes through
 * Blueprint.set(), which shifts z by Z_OFF into the actual 160-deep map,
 * leaving z 0..45 of the map for the parvis and the approach.
 */
const Z_OFF = 18;

/** Block y of the plateau top / cathedral floor slab (level 0). */
const G = 23;
/** Continuous x of the cathedral axis (cells 63 and 64 mirror each other). */
const AXIS = 64.0;

/** Plateau rectangle in design coordinates (inclusive); flattened to y = G. */
const PLATEAU = { x0: 24, x1: 103, z0: -Z_OFF, z1: 126 };

/** Main plan coordinates (all cell ranges inclusive). */
const NAVE_X0 = 58;
const NAVE_X1 = 69;
const ARC_N_X = [56, 57] as const;
const ARC_S_X = [70, 71] as const;
const AISLE_N_X = [50, 55] as const;
const AISLE_S_X = [72, 77] as const;
const OUTER_N_X = [48, 49] as const;
const OUTER_S_X = [78, 79] as const;

const NAVE_BAYS = [44, 52, 60, 68] as const; // bay boundary b: pier z=b..b+1, opening z=b+2..b+7
const NAVE_Z0 = 44;
const NAVE_Z1 = 75;
const CROSS_Z0 = 76;
const CROSS_Z1 = 89;
const TRANS_IN_Z0 = 78;
const TRANS_IN_Z1 = 87;
const CHOIR_Z0 = 90;
const CHOIR_Z1 = 99;
const APSE_CZ = 100.0;

const TOWER_N_X0 = 42;
const TOWER_S_X0 = 72;
const TOWER_Z0 = 30;
const TOWER_Z1 = 43;
const FACADE_Z0 = 30;
const FACADE_Z1 = 33;

const TRANS_END_N_X = [34, 35] as const;
const TRANS_END_S_X = [92, 93] as const;

/** Vertical section (levels above the floor slab at L=0). */
const L_AISLE_WALL_TOP = 16; // cornice level of the outer aisle / ambulatory walls
const L_SPRING_ARCADE = 9;
const ARCADE_RISE = 5;
const L_TRIF0 = 15;
const L_TRIF1 = 18;
const L_CLER0 = 20;
const L_CLER_SPRING = 25;
const CLER_RISE = 6;
const L_SPRING_VAULT = 30;
const VAULT_RISE = 8;
const L_EAVES = 37;
const L_TOWER_TOP = 49;

const MB = 0.75; // rose frame width in metres

// ---------------------------------------------------------------------------
// Blueprint canvas
// ---------------------------------------------------------------------------

class Blueprint {
  readonly blocks: Uint8Array;

  constructor(blocks: Uint8Array) {
    this.blocks = blocks;
  }

  private idx(x: number, y: number, z: number): number {
    return x + SX * (z + SZ * y);
  }

  /** Bounds check in design coordinates (z is shifted by Z_OFF on access). */
  inBounds(x: number, y: number, z: number): boolean {
    const mz = z + Z_OFF;
    return x >= 0 && x < SX && y >= 0 && y < SY && mz >= 0 && mz < SZ;
  }

  get(x: number, y: number, z: number): number {
    const mz = z + Z_OFF;
    if (x < 0 || x >= SX || y < 0 || y >= SY || mz < 0 || mz >= SZ) return AIR;
    return this.blocks[this.idx(x, y, mz)];
  }

  set(x: number, y: number, z: number, id: number): void {
    const mz = z + Z_OFF;
    if (x < 0 || x >= SX || y < 0 || y >= SY || mz < 0 || mz >= SZ) return;
    this.blocks[this.idx(x, y, mz)] = id;
  }

  getL(x: number, L: number, z: number): number {
    return this.get(x, G + L, z);
  }

  setL(x: number, L: number, z: number, id: number): void {
    this.set(x, G + L, z, id);
  }

  /** Inclusive box in level coordinates. */
  box(xa: number, xb: number, za: number, zb: number, La: number, Lb: number, id: number): void {
    const x0 = Math.min(xa, xb);
    const x1 = Math.max(xa, xb);
    const z0 = Math.min(za, zb);
    const z1 = Math.max(za, zb);
    const l0 = Math.min(La, Lb);
    const l1 = Math.max(La, Lb);
    for (let L = l0; L <= l1; L++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) this.setL(x, L, z, id);
      }
    }
  }

  /** Inclusive box in absolute y coordinates. */
  boxY(xa: number, xb: number, za: number, zb: number, ya: number, yb: number, id: number): void {
    const x0 = Math.min(xa, xb);
    const x1 = Math.max(xa, xb);
    const z0 = Math.min(za, zb);
    const z1 = Math.max(za, zb);
    for (let y = Math.min(ya, yb); y <= Math.max(ya, yb); y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) this.set(x, y, z, id);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

const GLASS_MIN = 16;
function isGlass(id: number): boolean {
  return id >= GLASS_MIN && id <= 21;
}

/**
 * Normalised pointed-arch profile: 1 at the crown (u = 0), 0 at the springing
 * (|u| >= halfSpan). Built from two circular arcs whose centres sit on the
 * springing line offset by halfSpan / 3 -> a Gothic pointed arch.
 */
function archProfile(u: number, halfSpan: number): number {
  const h = Math.max(0.5, halfSpan);
  const c = h / 3;
  const a = Math.abs(u);
  if (a >= h) return 0;
  const r = h + c;
  const top = Math.sqrt(r * r - c * c);
  const v = Math.sqrt(Math.max(0, r * r - (a + c) * (a + c)));
  return v / top;
}

/** Highest filled level of column i (0..span-1) of a pointed opening. */
function archTop(i: number, span: number, Ls: number, rise: number): number {
  const u = i + 0.5 - span / 2;
  return Ls + Math.round(rise * archProfile(u, span / 2));
}

type FillFn = (i: number, L: number, top: number) => number;

/** Shape an opening in a wall whose thickness runs along X (wall planes x0..x1), opening spans zStart..zStart+span-1. */
function openingAlongZ(
  bp: Blueprint,
  xa: number,
  xb: number,
  zStart: number,
  span: number,
  Lbottom: number,
  Ls: number,
  rise: number,
  fill: FillFn,
): void {
  for (let i = 0; i < span; i++) {
    const top = archTop(i, span, Ls, rise);
    for (let L = Lbottom; L <= top; L++) {
      const id = fill(i, L, top);
      for (let x = Math.min(xa, xb); x <= Math.max(xa, xb); x++) bp.setL(x, L, zStart + i, id);
    }
  }
}

/** Shape an opening in a wall whose thickness runs along Z (wall planes z0..z1), opening spans xStart..xStart+span-1. */
function openingAlongX(
  bp: Blueprint,
  za: number,
  zb: number,
  xStart: number,
  span: number,
  Lbottom: number,
  Ls: number,
  rise: number,
  fill: FillFn,
): void {
  for (let i = 0; i < span; i++) {
    const top = archTop(i, span, Ls, rise);
    for (let L = Lbottom; L <= top; L++) {
      const id = fill(i, L, top);
      for (let z = Math.min(za, zb); z <= Math.max(za, zb); z++) bp.setL(xStart + i, L, z, id);
    }
  }
}

/** Paints a one-block LIMESTONE ring around an opening on every layer of a Z-thick wall. */
function ringTrimAlongX(
  bp: Blueprint,
  za: number,
  zb: number,
  xStart: number,
  span: number,
  Lbottom: number,
  topMax: number,
  mat = LIMESTONE,
): void {
  for (let z = Math.min(za, za); z <= Math.max(za, zb); z++) {
    for (let L = Lbottom; L <= topMax + 1; L++) {
      for (let x = xStart - 1; x <= xStart + span; x++) {
        if (bp.getL(x, L, z) !== STONE_BRICK) continue;
        const n =
          bp.getL(x + 1, L, z) === AIR ||
          bp.getL(x - 1, L, z) === AIR ||
          bp.getL(x, L + 1, z) === AIR ||
          bp.getL(x, L - 1, z) === AIR;
        if (n) bp.setL(x, L, z, mat);
      }
    }
  }
}

/** Paints a one-block LIMESTONE ring around an opening on every layer of an X-thick wall. */
function ringTrimAlongZ(
  bp: Blueprint,
  xa: number,
  xb: number,
  zStart: number,
  span: number,
  Lbottom: number,
  topMax: number,
  mat = LIMESTONE,
): void {
  for (let x = Math.min(xa, xb); x <= Math.max(xa, xb); x++) {
    for (let L = Lbottom; L <= topMax + 1; L++) {
      for (let z = zStart - 1; z <= zStart + span; z++) {
        if (bp.getL(x, L, z) !== STONE_BRICK) continue;
        const n =
          bp.getL(x, L, z + 1) === AIR ||
          bp.getL(x, L, z - 1) === AIR ||
          bp.getL(x, L + 1, z) === AIR ||
          bp.getL(x, L - 1, z) === AIR;
        if (n) bp.setL(x, L, z, mat);
      }
    }
  }
}

function octagonMetric(dx: number, dz: number): number {
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  return Math.max(ax, az, (ax + az) / Math.SQRT2);
}

function deg(d: number): number {
  return (d * Math.PI) / 180;
}

// ---------------------------------------------------------------------------
// Stained glass patterns
// ---------------------------------------------------------------------------

/** Narrow 4-wide lancet: ruby borders, sapphire field, gold medallions every 4 rows. */
function glass4(i: number, L: number, L0: number): number {
  if (i === 0 || i === 3) return GLASS_RED;
  if ((L - L0) % 4 === 2) return GLASS_GOLD;
  return GLASS_BLUE;
}

/** Two-light 6-wide clerestory window with a stone mullion, jewelled glass and tracery head. */
function glassClerestory(span: number, L0: number, Ls: number): FillFn {
  return (i, L, top) => {
    const edge = i === 0 || i === span - 1;
    if (L > Ls + 2) {
      // tracery head
      if (edge) return GLASS_RED;
      if (L >= top) return GLASS_GOLD;
      if (L === top - 1 && i === 1) return GLASS_GOLD;
      return (i + L) % 2 === 0 ? GLASS_BLUE : GLASS_RED;
    }
    const isMullion = i === span / 2 - 1 || i === span / 2;
    if (isMullion && L <= Ls + 1) return LIMESTONE;
    if (edge) return GLASS_RED;
    if ((L - L0) % 5 === 2) return GLASS_GOLD;
    return GLASS_BLUE;
  };
}

/**
 * Colour/classification of one block of a rose window at offset (dx, dy) from
 * its centre. Returns null outside the window, LIMESTONE for frame and
 * tracery, or a glass block id. Designed for an outer radius of ~6 blocks and
 * scaled to whatever radius R is given, so the pattern lands cleanly on the
 * 1 m block grid.
 */
function roseColor(dx: number, dy: number, R: number): number | null {
  const r = Math.hypot(dx, dy);
  const frameIn = R - 0.55;
  const frameOut = R + 0.55;
  if (r > frameOut) return null;
  if (r > frameIn) return LIMESTONE;

  const ang = Math.atan2(dy, dx);
  const sector = (n: number): number => {
    const step = (Math.PI * 2) / n;
    const a = ang + Math.PI + step / 2; // sector 0 centred on the +x axis
    return ((Math.floor(a / step) % n) + n) % n;
  };

  const rn = (r / R) * 6.1; // normalised radius (pattern designed for R = 6.1)

  if (rn < 1.0) return GLASS_GOLD; // centre boss (2x2)
  if (rn < 1.9) return LIMESTONE; // inner ring
  if (rn < 3.25) {
    // eight inner petals, ruby and sapphire alternating
    const s = sector(8);
    return s % 2 === 0 ? GLASS_RED : GLASS_BLUE;
  }
  if (rn < 3.75) return LIMESTONE; // main tracery ring
  // sixteen outer petals: sapphire field with gold and ruby jewels
  const s = sector(16);
  if (s % 2 === 0) return GLASS_BLUE;
  if (s % 4 === 1) return s % 8 === 1 ? GLASS_GOLD : GLASS_WHITE;
  return s % 8 === 3 ? GLASS_RED : GLASS_VIOLET;
}

// ---------------------------------------------------------------------------
// 1. Terrain: hilltop plateau above the natural landscape
// ---------------------------------------------------------------------------

function reshapePlateau(bp: Blueprint): void {
  for (let z = PLATEAU.z0; z <= PLATEAU.z1; z++) {
    for (let x = PLATEAU.x0; x <= PLATEAU.x1; x++) {
      for (let y = 1; y < SY; y++) {
        let id = AIR;
        if (y <= G - 3) id = STONE;
        else if (y <= G - 1) id = DIRT;
        else if (y === G) id = GRASS;
        bp.set(x, y, z, id);
      }
    }
  }
}

/** Grounds: paved parvis, cypress avenue, a few round trees on the plateau flanks. */
function buildGrounds(bp: Blueprint): void {
  // Parvis: design z -18..28 (the full 46 m approach), x 36..91.
  const zFront = -Z_OFF;
  for (let z = zFront; z <= 28; z++) {
    for (let x = 36; x <= 91; x++) {
      let id: number;
      if (x === 36 || x === 91 || z === 28) id = COBBLESTONE;
      else if (x >= 60 && x <= 67) id = LIMESTONE;
      else if (x === 58 || x === 59 || x === 68 || x === 69) id = COBBLESTONE;
      else if (x % 4 === 0 || z % 4 === 0) id = COBBLESTONE;
      else id = STONE_BRICK;
      bp.set(x, G, z, id);
    }
  }
  // A dressed-stone processional stripe down the middle of the path
  for (let z = zFront; z <= 27; z++) {
    bp.set(64, G, z, STONE_BRICK);
    bp.set(63, G, z, STONE_BRICK);
  }

  // Cypress avenue flanking the parvis
  for (const x of [34, 93]) {
    for (const z of [-14, -6, 2, 10, 18, 26]) cypress(bp, x, z);
  }

  // Round trees on the plateau flanks (well clear of the cathedral)
  const trees: Array<[number, number]> = [
    [28, 44],
    [30, 68],
    [27, 92],
    [31, 114],
    [99, 44],
    [97, 68],
    [100, 92],
    [96, 114],
  ];
  for (const [x, z] of trees) roundTree(bp, x, z);
}

function cypress(bp: Blueprint, x: number, z: number): void {
  for (let L = 1; L <= 3; L++) bp.setL(x, L, z, LOG);
  for (let L = 3; L <= 12; L++) {
    if (L === 3) {
      bp.setL(x, L, z, LEAVES);
      continue;
    }
    const radius = L <= 9 ? 1 : 0;
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (radius === 1 && Math.abs(dx) === 1 && Math.abs(dz) === 1) continue;
        bp.setL(x + dx, L, z + dz, LEAVES);
      }
    }
  }
}

function roundTree(bp: Blueprint, x: number, z: number): void {
  const trunkH = 4 + ((x * 7 + z * 13) % 2);
  let topY = G;
  for (let i = 1; i <= trunkH; i++) {
    bp.set(x, G + i, z, LOG);
    topY = G + i;
  }
  for (let dy = -2; dy <= 2; dy++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx * dx + dy * dy + dz * dz > 4) continue;
        if (dx === 0 && dz === 0 && dy < 0) continue;
        const cur = bp.get(x + dx, topY + dy, z + dz);
        if (cur === AIR) bp.set(x + dx, topY + dy, z + dz, LEAVES);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Floors (L = 0)
// ---------------------------------------------------------------------------

function checker(x: number, z: number, size: number): number {
  const cx = Math.floor(x / size);
  const cz = Math.floor(z / size);
  return (cx + cz) & 1 ? LIMESTONE : STONE_BRICK;
}

function buildFloors(bp: Blueprint): void {
  // ---- Slab for every part of the building footprint -----------------------
  bp.box(48, 79, 44, 99, 0, 0, STONE_BRICK); // straight body incl. aisles
  bp.box(34, 93, 76, 89, 0, 0, STONE_BRICK); // transept incl. walls
  bp.box(42, 85, 30, 43, 0, 0, STONE_BRICK); // west block incl. towers
  for (let z = 100; z < SZ; z++) {
    for (let x = 36; x <= 91; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      if (Math.hypot(dx, dz) < 16.0) bp.setL(x, 0, z, STONE_BRICK);
    }
  }

  // ---- Nave floor: sapphire border, 2x2 limestone / ashlar checks ----------
  for (let z = 44; z <= 75; z++) {
    for (let x = 58; x <= 69; x++) {
      let id = checker(x, z, 2);
      if (x === 58 || x === 69) id = SLATE;
      bp.setL(x, 0, z, id);
    }
  }
  // Labyrinth medallion at the centre of the nave (centre x=64, z=60)
  for (let z = 53; z <= 67; z++) {
    for (let x = 57; x <= 70; x++) {
      const r = Math.hypot(x + 0.5 - AXIS, z + 0.5 - 60.0);
      if (r >= 3.85) continue;
      const ring = Math.floor(r * 1.55);
      bp.setL(x, 0, z, ring % 2 === 0 ? SLATE : LIMESTONE);
    }
  }

  // ---- Narthex: 2x2 checks ------------------------------------------------
  for (let z = 34; z <= 43; z++) {
    for (let x = 56; x <= 71; x++) bp.setL(x, 0, z, checker(x, z, 2));
  }

  // ---- Crossing and transept arms: 2x2 checks ------------------------------
  for (let z = 78; z <= 87; z++) {
    for (let x = 76; x <= 91; x++) bp.setL(x, 0, z, checker(x + 2, z, 2));
    for (let x = 36; x <= 55; x++) bp.setL(x, 0, z, checker(x, z + 2, 2));
  }
  for (let z = 78; z <= 87; z++) {
    for (let x = 58; x <= 69; x++) {
      bp.setL(x, 0, z, (x + z) % 2 === 0 ? LIMESTONE : STONE_BRICK);
    }
  }

  // ---- Choir: limestone field with slate border ----------------------------
  for (let z = 90; z <= 99; z++) {
    for (let x = 58; x <= 69; x++) {
      bp.setL(x, 0, z, x === 58 || x === 69 ? SLATE : LIMESTONE);
    }
  }

  // ---- Apse: concentric stone rings, limestone sanctuary -------------------
  for (let z = 100; z < SZ; z++) {
    for (let x = 36; x <= 91; x++) {
      const r = Math.hypot(x + 0.5 - AXIS, z + 0.5 - APSE_CZ);
      if (r >= 16.0) continue;
      let id: number;
      if (r < 6.2) id = LIMESTONE;
      else if (r < 8.0) id = STONE_BRICK;
      else if (r < 14.0) id = Math.floor(r) % 2 === 0 ? LIMESTONE : STONE_BRICK;
      else id = STONE_BRICK;
      bp.setL(x, 0, z, id);
    }
  }

  // ---- Tower ground rooms & aisle strips -----------------------------------
  for (const tx0 of [TOWER_N_X0, TOWER_S_X0]) {
    for (let z = 32; z <= 41; z++) {
      for (let x = tx0 + 2; x <= tx0 + 11; x++) bp.setL(x, 0, z, checker(x, z, 2));
    }
  }
  for (let z = 44; z <= 75; z++) {
    for (let x = 50; x <= 55; x++) {
      bp.setL(x, 0, z, x === 55 ? SLATE : checker(x, z, 2));
      bp.setL(127 - x, 0, z, x === 55 ? SLATE : checker(x, z, 2));
    }
  }
  for (let z = 90; z <= 99; z++) {
    for (let x = 50; x <= 55; x++) {
      bp.setL(x, 0, z, x === 55 ? SLATE : checker(x, z, 2));
      bp.setL(127 - x, 0, z, x === 55 ? SLATE : checker(x, z, 2));
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Aisles and nave elevation (arcade walls, triforium, clerestory)
// ---------------------------------------------------------------------------

function buildNaveWalls(bp: Blueprint): void {
  // ---- Aisle outer walls (interrupted by the transept at z 76..89) ---------
  const outerWallSegments: Array<[number, number]> = [
    [NAVE_Z0, NAVE_Z1],
    [CHOIR_Z0, APSE_CZ],
  ];
  for (const [xa, xb] of [OUTER_N_X, OUTER_S_X]) {
    for (const [zs, ze] of outerWallSegments) {
      bp.box(xa, xb, zs, ze, 0, L_AISLE_WALL_TOP - 1, STONE_BRICK);
      bp.box(xa, xb, zs, ze, L_AISLE_WALL_TOP, L_AISLE_WALL_TOP, LIMESTONE); // cornice
      // low plinth band
      const ext = xa === OUTER_N_X[0] ? xa : xb;
      for (let z = zs; z <= ze; z++) bp.setL(ext, 0, z, COBBLESTONE);
    }
    // aisle windows: one 4-light lancet per bay
    for (const b of NAVE_BAYS) {
      openingAlongZ(bp, xa, xb, b + 3, 4, 4, 7, 3, (i, L) => glass4(i, L, 4));
      bp.box(xa, xb, b + 3, b + 6, 3, 3, LIMESTONE); // sill
    }
    openingAlongZ(bp, xa, xb, 93, 4, 4, 7, 3, (i, L) => glass4(i, L, 4));
    bp.box(xa, xb, 93, 96, 3, 3, LIMESTONE);
  }

  // ---- Arcade walls (nave z 44..75, choir z 90..99) -------------------------
  const arcadeSegments: Array<[number, number]> = [
    [NAVE_Z0, NAVE_Z1],
    [CHOIR_Z0, CHOIR_Z1],
  ];
  for (const [xs, xe] of arcadeSegments) {
    for (const [xa, xb] of [ARC_N_X, ARC_S_X]) {
      bp.box(xa, xb, xs, xe, 0, L_EAVES, STONE_BRICK);
    }
  }

  // Piers (limestone) at bay boundaries
  const pierStarts: Array<{ xs: number; xe: number; b: number }> = [
    ...NAVE_BAYS.map((b) => ({ xs: NAVE_Z0, xe: NAVE_Z1, b })),
    { xs: CHOIR_Z0, xe: CHOIR_Z1, b: 90 },
    { xs: CHOIR_Z0, xe: CHOIR_Z1, b: 98 },
  ];
  for (const p of pierStarts) {
    for (const [xa, xb] of [ARC_N_X, ARC_S_X]) {
      bp.box(xa, xb, p.b, p.b + 1, 0, 14, LIMESTONE);
    }
  }
  // Crossing piers: 2x2 dressed stone up to the vault springing
  for (const zc of [CROSS_Z0, CROSS_Z1 - 1]) {
    for (const [xa, xb] of [ARC_N_X, ARC_S_X]) {
      bp.box(xa, xb, zc, zc + 1, 0, L_SPRING_VAULT - 1, LIMESTONE);
    }
  }

  // Arcade arches + triforium + clerestory for the nave bays and choir bay
  const bays = [...NAVE_BAYS, 90];
  for (const b of bays) {
    for (const isNorth of [true, false]) {
      const [xa, xb] = isNorth ? ARC_N_X : ARC_S_X;
      const naveFace = isNorth ? ARC_N_X[1] : ARC_S_X[0];
      // pointed arcade opening
      openingAlongZ(bp, xa, xb, b + 2, 6, 1, L_SPRING_ARCADE, ARCADE_RISE, () => AIR);
      // limestone voussoir ring above the arch
      for (let i = 0; i < 6; i++) {
        const top = archTop(i, 6, L_SPRING_ARCADE, ARCADE_RISE);
        for (let x = xa; x <= xb; x++) bp.setL(x, top + 1, b + 2 + i, LIMESTONE);
      }
      // triforium: string courses + blind arcade of niches on the nave face
      for (let z = b + 2; z <= b + 7; z++) {
        bp.setL(naveFace, L_TRIF0, z, LIMESTONE);
        bp.setL(naveFace, L_TRIF1, z, LIMESTONE);
        for (let L = L_TRIF0 + 1; L <= L_TRIF1 - 1; L++) {
          const rel = (z - (b + 2)) % 3;
          if (rel === 0) bp.setL(naveFace, L, z, LIMESTONE);
          else bp.setL(naveFace, L, z, AIR); // 1-deep niche -> real shadow
        }
      }
      // clerestory window
      openingAlongZ(bp, xa, xb, b + 2, 6, L_CLER0, L_CLER_SPRING, CLER_RISE, glassClerestory(6, L_CLER0, L_CLER_SPRING));
      // sill
      bp.box(xa, xb, b + 2, b + 7, L_CLER0 - 1, L_CLER0 - 1, LIMESTONE);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Vaults and ceilings
// ---------------------------------------------------------------------------

function naveVaultL(x: number): number {
  return L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(x + 0.5 - AXIS, 6.0));
}

function narthexVaultL(x: number): number {
  return L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(x + 0.5 - AXIS, 8.0));
}

function aisleCeilingL(x: number, north: boolean): number {
  const cx = north ? 53.0 : 75.0;
  return 9 + Math.round(3 * archProfile(x + 0.5 - cx, 3.0));
}

function transeptVaultL(z: number): number {
  return L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(z + 0.5 - 83.0, 5.0));
}

function buildVaults(bp: Blueprint): void {
  // ---- Narthex barrel vault (spans the full 16 m between the towers) -------
  for (let z = 34; z <= 44; z++) {
    for (let x = 56; x <= 71; x++) bp.setL(x, narthexVaultL(x), z, STONE_BRICK);
  }
  for (const z of [36, 40, 44]) {
    for (let x = 56; x <= 71; x++) bp.setL(x, narthexVaultL(x), z, LIMESTONE);
  }

  // ---- Nave + choir pointed barrel vault (web) -----------------------------
  for (let x = NAVE_X0; x <= NAVE_X1; x++) {
    const Lv = naveVaultL(x);
    for (let z = 46; z <= 75; z++) bp.setL(x, Lv, z, STONE_BRICK);
    for (let z = 90; z <= 99; z++) bp.setL(x, Lv, z, STONE_BRICK);
    // Great crossing arches (thick where the narthex vault meets the nave)
    for (let z = 76; z <= 77; z++) bp.setL(x, Lv, z, LIMESTONE);
    for (let z = 88; z <= 89; z++) bp.setL(x, Lv, z, LIMESTONE);
  }
  // Narthex -> nave transition arch at z=45 (fills the step between the two profiles)
  for (let x = 58; x <= 69; x++) {
    const lo = naveVaultL(x);
    const hi = Math.max(lo, narthexVaultL(x));
    for (let L = lo; L <= hi; L++) bp.setL(x, L, 45, LIMESTONE);
  }

  // ---- Transverse ribs at bay boundaries -----------------------------------
  for (const b of NAVE_BAYS) {
    for (let x = NAVE_X0; x <= NAVE_X1; x++) bp.setL(x, naveVaultL(x), b + 1, LIMESTONE);
  }
  for (let x = NAVE_X0; x <= NAVE_X1; x++) bp.setL(x, naveVaultL(x), 91, LIMESTONE);

  // ---- Diagonal ribs in every bay (nave + choir straight bay) --------------
  for (const b of [...NAVE_BAYS, 90]) {
    drawBayDiagonals(bp, b + 2, b + 7);
  }

  // ---- Aisle ceilings: small pointed barrels + transverse ribs -------------
  for (const isNorth of [true, false]) {
    const [xa, xb] = isNorth ? AISLE_N_X : AISLE_S_X;
    for (const [zs, ze] of [
      [44, 75],
      [90, 99],
    ] as Array<[number, number]>) {
      for (let z = zs; z <= ze; z++) {
        for (let x = xa; x <= xb; x++) bp.setL(x, aisleCeilingL(x, isNorth), z, STONE_BRICK);
      }
    }
    for (const z of [45, 53, 61, 69, 91, 99]) {
      for (let x = xa; x <= xb; x++) bp.setL(x, aisleCeilingL(x, isNorth), z, LIMESTONE);
    }
  }

  // ---- Transept barrel (spans z, runs x 36..91) + ribs ----------------------
  for (let x = 36; x <= 91; x++) {
    for (let z = TRANS_IN_Z0; z <= TRANS_IN_Z1; z++) {
      bp.setL(x, transeptVaultL(z), z, STONE_BRICK);
    }
  }
  for (const x of [37, 46, 57, 70, 81, 90]) {
    for (let z = TRANS_IN_Z0; z <= TRANS_IN_Z1; z++) bp.setL(x, transeptVaultL(z), z, LIMESTONE);
  }
  // crossing diagonals
  drawCrossingDiagonals(bp);

  // ---- Apse half-dome (radial pointed vault) + radial ribs ------------------
  for (let z = 100; z <= 107; z++) {
    for (let x = 56; x <= 71; x++) {
      const r = Math.hypot(x + 0.5 - AXIS, z + 0.5 - APSE_CZ);
      if (r >= 6.0) continue;
      bp.setL(x, L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(r, 6.0)), z, STONE_BRICK);
    }
  }
  for (let z = 100; z <= 107; z++) {
    for (let x = 56; x <= 71; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      const r = Math.hypot(dx, dz);
      if (r >= 6.0) continue;
      const theta = Math.atan2(dx, dz);
      const Lv = L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(r, 6.0));
      let rib = Math.abs(r - 3.1) < 0.36;
      for (const pdeg of APSE_PIERS) {
        let da = theta - deg(pdeg);
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        if (r * Math.abs(da) < 0.55) rib = true;
      }
      if (rib && r > 0.55) bp.setL(x, Lv, z, LIMESTONE);
    }
  }
}

/** Two crossing diagonal ribs inside a nave bay spanning z0..z1 (cells) and x 58..69. */
function drawBayDiagonals(bp: Blueprint, z0: number, z1: number): void {
  void z1;
  const halfDiagPlan = Math.hypot(5.5, 2.5);
  const dirLen = Math.hypot(11, 5);
  // Bay centre in continuous coords: x = 64.0, z = z0 + 3.0 (cells z0..z0+5)
  const midZ = z0 + 3.0;
  for (let k = 0; k <= 80; k++) {
    const t = k / 80;
    const px = 58.5 + t * 11;
    // diagonal A (z0 -> z1)
    let pz = z0 + 0.5 + t * 5;
    let d = ((px - AXIS) * 11 + (pz - midZ) * 5) / dirLen;
    let L = L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(d, halfDiagPlan));
    bp.setL(Math.floor(px), L, Math.floor(pz), LIMESTONE);
    // diagonal B (z1 -> z0)
    pz = z0 + 5.5 - t * 5;
    d = ((px - AXIS) * 11 - (pz - midZ) * 5) / dirLen;
    L = L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(d, halfDiagPlan));
    bp.setL(Math.floor(px), L, Math.floor(pz), LIMESTONE);
  }
}

/** Crossing star ribs: two diagonals across x 58..69, z 78..87. */
function drawCrossingDiagonals(bp: Blueprint): void {
  const dirLen = Math.hypot(11, 9);
  const halfDiag = dirLen / 2;
  for (let k = 0; k <= 90; k++) {
    const t = k / 90;
    const px = 58.5 + t * 11;
    let pz = TRANS_IN_Z0 + 0.5 + t * 9;
    let d = ((px - AXIS) * 11 + (pz - 83.0) * 9) / dirLen;
    let L = L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(d, halfDiag));
    bp.setL(Math.floor(px), L, Math.floor(pz), LIMESTONE);
    pz = TRANS_IN_Z1 + 0.5 - t * 9;
    d = ((px - AXIS) * 11 - (pz - 83.0) * 9) / dirLen;
    L = L_SPRING_VAULT + Math.round(VAULT_RISE * archProfile(d, halfDiag));
    bp.setL(Math.floor(px), L, Math.floor(pz), LIMESTONE);
  }
}

// ---------------------------------------------------------------------------
// 5. Transept (walls, windows, rosaces, portals, roof, gables)
// ---------------------------------------------------------------------------

function buildTransept(bp: Blueprint): void {
  // ---- Long walls -----------------------------------------------------------
  // North wall of the transept: z 76..77, x 34..57 and 70..93 (opening x 58..69 at the crossing)
  for (const zc of [CROSS_Z0, CROSS_Z1 - 1]) {
    bp.box(TRANS_END_N_X[0], ARC_N_X[1], zc, zc + 1, 0, L_EAVES, STONE_BRICK);
    bp.box(ARC_S_X[0], TRANS_END_S_X[1], zc, zc + 1, 0, L_EAVES, STONE_BRICK);
  }
  // ---- End walls ------------------------------------------------------------
  bp.box(TRANS_END_N_X[0], TRANS_END_N_X[1], CROSS_Z0, CROSS_Z1, 0, L_EAVES, STONE_BRICK);
  bp.box(TRANS_END_S_X[0], TRANS_END_S_X[1], CROSS_Z0, CROSS_Z1, 0, L_EAVES, STONE_BRICK);

  // ---- Clerestory windows + triforium on both long walls -------------------
  for (const [zc, face] of [
    [CROSS_Z0, CROSS_Z0 + 1], // north wall, interior face z=77
    [CROSS_Z1 - 1, CROSS_Z1 - 1], // south wall, interior face z=88
  ] as Array<[number, number]>) {
    const windowStarts = [38, 48, 74, 84];
    for (const xs of windowStarts) {
      openingAlongX(bp, zc, zc + 1, xs, 6, L_CLER0, L_CLER_SPRING, CLER_RISE, glassClerestory(6, L_CLER0, L_CLER_SPRING));
      bp.box(xs, xs + 5, zc, zc + 1, L_CLER0 - 1, L_CLER0 - 1, LIMESTONE);
    }
    // triforium along the interior face of each arm
    for (const [xa, xb] of [
      [36, 55],
      [72, 91],
    ] as Array<[number, number]>) {
      // keep clear of piers: the face spans the arm interior
      for (let x = xa; x <= xb; x++) {
        bp.setL(x, L_TRIF0, face, LIMESTONE);
        bp.setL(x, L_TRIF1, face, LIMESTONE);
        for (let L = L_TRIF0 + 1; L <= L_TRIF1 - 1; L++) {
          bp.setL(x, L, face, x % 3 === 0 ? LIMESTONE : AIR);
        }
      }
    }
    // triforium on the crossing-side stretch of the walls (between arm and crossing)
    // (x 56..57 and 70..71 at z 76..77 are the crossing piers, above them plain wall)
  }

  // ---- End portals (north and south) ----------------------------------------
  for (const [x0, x1] of [TRANS_END_N_X, TRANS_END_S_X]) {
    openingAlongZ(bp, x0, x1, 80, 6, 1, 6, 5, () => AIR);
    ringTrimAlongZ(bp, x0, x1, 80, 6, 1, 11);
  }

  // ---- Rose windows on the end walls ---------------------------------------
  const ROSE_R = 5.2;
  for (let z = CROSS_Z0; z <= CROSS_Z1; z++) {
    for (let L = 18; L <= 33; L++) {
      const c = roseColor(z + 0.5 - 83.0, L - 25.0 + 0.5, ROSE_R);
      if (c === null) continue;
      if (isGlass(c)) {
        bp.setL(TRANS_END_N_X[0], L, z, c);
        bp.setL(TRANS_END_N_X[1], L, z, c);
        bp.setL(TRANS_END_S_X[0], L, z, c);
        bp.setL(TRANS_END_S_X[1], L, z, c);
      } else {
        bp.setL(TRANS_END_N_X[0], L, z, c);
        bp.setL(TRANS_END_N_X[1], L, z, c);
        bp.setL(TRANS_END_S_X[0], L, z, c);
        bp.setL(TRANS_END_S_X[1], L, z, c);
      }
    }
  }

  // ---- Transept roof (ridge along x at z=83, eaves L=37 at z=76 / 89) -------
  for (let z = CROSS_Z0; z <= CROSS_Z1; z++) {
    const dist = Math.abs(z + 0.5 - 83.0);
    const Lr = L_EAVES + Math.round((7.5 - dist) * 8.5 / 7.5);
    for (let x = 34; x <= 93; x++) {
      bp.setL(x, Lr, z, SLATE);
      bp.setL(x, Lr - 1, z, SLATE);
    }
  }

  // ---- End gables ------------------------------------------------------------
  for (const [x0, x1] of [TRANS_END_N_X, TRANS_END_S_X]) {
    for (let z = CROSS_Z0; z <= CROSS_Z1; z++) {
      const dist = Math.abs(z + 0.5 - 83.0);
      const top = 38 + Math.round(8.5 * Math.max(0, 1 - dist / 7.5));
      for (let L = 38; L <= top; L++) {
        const id = L === top ? LIMESTONE : L === top - 1 ? LIMESTONE : STONE_BRICK;
        bp.setL(x0, L, z, id);
        bp.setL(x1, L, z, id);
      }
    }
    // golden cross crowning each gable (sits on the apex)
    const xa = x0;
    const xb = x1;
    bp.box(xa, xb, 82, 83, 47, 53, GOLD);
    bp.box(xa, xb, 79, 86, 50, 51, GOLD);
  }
}

// ---------------------------------------------------------------------------
// 6. Apse, ambulatory, radiating chapels
// ---------------------------------------------------------------------------

/** Apse ring pier angles in degrees from the east axis (+z), positive toward +x. */
const APSE_PIERS = [-90, -54, -18, 18, 54, 90] as const;
/** Cornice level of the apse's ambulatory outer wall (lower than the straight aisles). */
const APSE_WALL_TOP = 13;
/** Sector / chapel centre angles. */
const APSE_SECTORS = [-72, -36, 0, 36, 72] as const;

function angDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function buildApse(bp: Blueprint): void {
  // ---- Choir wall ring (r 6..8) ---------------------------------------------
  for (let z = 100; z <= 108; z++) {
    for (let x = 55; x <= 72; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      const r = Math.hypot(dx, dz);
      if (r < 6.0 || r >= 8.0) continue;
      const theta = Math.atan2(dx, dz);

      // pier zone?
      let pier = false;
      for (const p of APSE_PIERS) {
        if (Math.abs(r * angDiff(theta, deg(p))) <= 0.95) pier = true;
      }

      // full wall from floor to eaves
      for (let L = 0; L <= L_EAVES; L++) bp.setL(x, L, z, STONE_BRICK);

      if (pier) {
        for (let L = 0; L <= L_SPRING_VAULT - 1; L++) bp.setL(x, L, z, LIMESTONE);
        continue;
      }

      // sector assignment
      let sc = 0;
      let best = Infinity;
      for (const s of APSE_SECTORS) {
        const d = Math.abs(angDiff(theta, deg(s)));
        if (d < best) {
          best = d;
          sc = s;
        }
      }
      const halfOpen = deg(18) * 7.0 - 0.95; // tangential half width of the opening
      const u = r * angDiff(theta, deg(sc));
      const un = Math.max(-1, Math.min(1, u / halfOpen));

      // arcade opening (pointed)
      const arcTopL = L_SPRING_ARCADE + Math.round(4 * archProfile(un * halfOpen, halfOpen));
      for (let L = 1; L <= arcTopL; L++) bp.setL(x, L, z, AIR);
      // limestone arch ring above
      bp.setL(x, arcTopL + 1, z, LIMESTONE);

      // triforium: string courses + shallow niche
      bp.setL(x, L_TRIF0, z, LIMESTONE);
      bp.setL(x, L_TRIF1, z, LIMESTONE);
      for (let L = L_TRIF0 + 1; L <= L_TRIF1 - 1; L++) {
        bp.setL(x, L, z, Math.abs(un) < 0.78 ? AIR : LIMESTONE);
      }

      // clerestory window (stained glass)
      const winTop = L_CLER_SPRING + Math.round(5 * archProfile(un * halfOpen, halfOpen));
      for (let L = L_CLER0; L <= winTop; L++) {
        let g: number;
        if (L >= L_CLER_SPRING + 1) g = (Math.round(u * 2) + L) % 2 === 0 ? GLASS_GOLD : GLASS_RED;
        else if (Math.abs(un) > 0.72) g = GLASS_RED;
        else g = (L + Math.round(u * 1.5)) % 4 === 0 ? GLASS_GOLD : GLASS_BLUE;
        bp.setL(x, L, z, g);
      }
      // window sill
      bp.setL(x, L_CLER0 - 1, z, LIMESTONE);
    }
  }

  // ---- Ambulatory: ceiling vault + outer wall ring --------------------------
  for (let z = 100; z <= 120; z++) {
    for (let x = 46; x <= 81; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      const r = Math.hypot(dx, dz);
      if (r >= 16.0) continue;
      const theta = Math.atan2(dx, dz);
      if (r >= 8.0 && r < 14.0) {
        // ambulatory ceiling (pointed barrel ring)
        const Lc = 9 + Math.round(3 * archProfile(r - 11.0, 3.0));
        let id = STONE_BRICK;
        for (const p of APSE_PIERS) {
          if (Math.abs(r * angDiff(theta, deg(p))) < 0.6) id = LIMESTONE;
        }
        bp.setL(x, Lc, z, id);
      } else if (r >= 14.0 && r < 16.0) {
        // outer wall: ashlar up to the cornice; the ambulatory roof rises behind it
        for (let L = 0; L <= APSE_WALL_TOP - 1; L++) bp.setL(x, L, z, STONE_BRICK);
        bp.setL(x, APSE_WALL_TOP, z, LIMESTONE);
        bp.setL(x, 0, z, COBBLESTONE);
      }
    }
  }

  // ---- Radiating chapels (five apsidioles with one tall outward lancet each) --
  for (const s of APSE_SECTORS) {
    const dirx = Math.sin(deg(s));
    const dirz = Math.cos(deg(s));
    const cx = AXIS + 16.8 * dirx;
    const cz = APSE_CZ + 16.8 * dirz;

    for (let z = 100; z <= 126; z++) {
      for (let x = 44; x <= 86; x++) {
        const ex = x + 0.5 - cx;
        const ez = z + 0.5 - cz;
        const rc = Math.hypot(ex, ez);
        if (rc >= 3.7) continue;
        const outward = rc > 0.01 ? (ex * dirx + ez * dirz) / rc : 1;
        const tangential = ex * dirz - ez * dirx;

        const rAll = Math.hypot(x + 0.5 - AXIS, z + 0.5 - APSE_CZ);
        if (rc < 2.4) {
          // interior + opening through the ambulatory outer wall
          bp.setL(x, 0, z, LIMESTONE);
          for (let L = 1; L <= 9; L++) bp.setL(x, L, z, AIR);
          for (let L = 10; L <= APSE_WALL_TOP - 1; L++) bp.setL(x, L, z, STONE_BRICK);
          bp.setL(x, APSE_WALL_TOP, z, LIMESTONE);
        } else if (rAll >= 14.0) {
          // chapel wall (never intrudes into the ambulatory) with a tall outward lancet
          for (let L = 0; L <= 12; L++) bp.setL(x, L, z, STONE_BRICK);
          if (outward > 0.25 && Math.abs(tangential) <= 1.05) {
            const topL = Math.abs(tangential) <= 0.55 ? 10 : 9;
            bp.setL(x, 3, z, LIMESTONE); // sill
            for (let L = 4; L <= topL; L++) {
              let g: number;
              if (L === topL) g = GLASS_GOLD;
              else if (Math.abs(tangential) <= 0.55) g = L % 3 === 1 ? GLASS_GOLD : GLASS_BLUE;
              else g = GLASS_RED;
              bp.setL(x, L, z, g);
            }
          }
        }
        // slate half-dome roof with a small gold finial
        if (rAll >= 14.0) {
          const Lr = 13 + Math.round((3.7 - rc) * 1.0);
          bp.setL(x, Lr, z, SLATE);
          bp.setL(x, Lr - 1, z, SLATE);
          if (rc < 0.8) {
            bp.setL(x, Lr + 1, z, GOLD);
            bp.setL(x, Lr + 2, z, GOLD);
          }
        }
      }
    }
  }

  // ---- Apse roofs: concentric cones + ambulatory lean-to ---------------------
  for (let z = 100; z <= 127; z++) {
    for (let x = 42; x <= 85; x++) {
      const r = Math.hypot(x + 0.5 - AXIS, z + 0.5 - APSE_CZ);
      if (r < 8.6) {
        const Lr = L_EAVES + Math.round((8.6 - r) * 8.4 / 8.6);
        bp.setL(x, Lr, z, SLATE);
        bp.setL(x, Lr - 1, z, SLATE);
      }
      if (r >= 8.0 && r < 14.0) {
        // lean-to ambulatory roof rising from the outer wall toward the choir wall
        const Lr = APSE_WALL_TOP + Math.round((13.5 - r) * 0.85);
        bp.setL(x, Lr, z, SLATE);
        bp.setL(x, Lr - 1, z, SLATE);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Straight roofs (aisles, nave + choir, crossing gables)
// ---------------------------------------------------------------------------

/** Aisle roof height at cell x (north aisle rises x=50 -> 55; south: mirrors). */
function aisleRoofL(x: number): number {
  if (x <= 55) return 16 + Math.round(((x - 50) * 4) / 5);
  return 16 + Math.round(((77 - x) * 4) / 5);
}

function naveRoofL(x: number): number {
  const dist = Math.abs(x + 0.5 - AXIS);
  return L_EAVES + Math.round(((7.5 - dist) * 8.5) / 7.5);
}

function buildRoofs(bp: Blueprint): void {
  // ---- Aisle lean-to roofs --------------------------------------------------
  for (const [zs, ze] of [
    [44, 75],
    [90, 99],
  ] as Array<[number, number]>) {
    for (let z = zs; z <= ze; z++) {
      for (let x = 50; x <= 55; x++) {
        const Lr = aisleRoofL(x);
        bp.setL(x, Lr, z, SLATE);
        bp.setL(x, Lr - 1, z, SLATE);
      }
      for (let x = 72; x <= 77; x++) {
        const Lr = aisleRoofL(x);
        bp.setL(x, Lr, z, SLATE);
        bp.setL(x, Lr - 1, z, SLATE);
      }
    }
  }

  // ---- Nave + choir steep gable roof ---------------------------------------
  for (const [zs, ze] of [
    [34, NAVE_Z1],
    [CHOIR_Z0, CHOIR_Z1],
  ] as Array<[number, number]>) {
    for (let z = zs; z <= ze; z++) {
      for (let x = 56; x <= 71; x++) {
        const Lr = naveRoofL(x);
        bp.setL(x, Lr, z, SLATE);
        bp.setL(x, Lr - 1, z, SLATE);
      }
    }
  }
  // Gold ridge cresting along the nave and choir (small, elegant accent)
  for (const [zs, ze] of [
    [34, NAVE_Z1],
    [CHOIR_Z0, CHOIR_Z1],
  ] as Array<[number, number]>) {
    for (let z = zs; z <= ze; z += 2) {
      bp.setL(63, naveRoofL(63) + 1, z, GOLD);
      bp.setL(64, naveRoofL(64) + 1, z, GOLD);
    }
  }

  // ---- Crossing gables where the nave and choir roofs meet the transept ----
  for (const zg of [CROSS_Z0, CROSS_Z1]) {
    for (let x = 57; x <= 70; x++) {
      const top = naveRoofL(x);
      if (top <= 38) continue;
      for (let L = 38; L <= top; L++) {
        bp.setL(x, L, zg, L === top ? LIMESTONE : STONE_BRICK);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 8. Flying buttresses (straight sections and apse)
// ---------------------------------------------------------------------------

function buildStraightButtress(bp: Blueprint, xBase: number, b: number): void {
  // pier x = xBase..xBase+3, z = b..b+1
  const xc = xBase + 2.0;
  const zc = b + 1.0;
  bp.box(xBase, xBase + 3, b, b + 1, 0, 20, STONE_BRICK);
  bp.box(xBase, xBase + 3, b, b + 1, 21, 21, LIMESTONE);
  // pinnacle shaft + slate spirelet + gold finial (octagonal about (xc, zc))
  for (let z = b - 1; z <= b + 2; z++) {
    for (let x = xBase - 1; x <= xBase + 4; x++) {
      const dx = x + 0.5 - xc;
      const dz = z + 0.5 - zc;
      const oct = octagonMetric(dx, dz);
      if (oct <= 1.05) {
        for (let L = 22; L <= 26; L++) bp.setL(x, L, z, LIMESTONE);
      }
      for (let L = 27; L <= 31; L++) {
        const rl = Math.max(0.75, 1.6 * (32 - L) / 5);
        if (oct <= rl) bp.setL(x, L, z, SLATE);
      }
      if (oct <= 0.8) {
        bp.setL(x, 32, z, GOLD);
        bp.setL(x, 33, z, GOLD);
      }
    }
  }
  // flyer arch from the pier to the clerestory wall
  const north = xBase < 64;
  for (let x = 47; x <= 56; x++) {
    const px = north ? x : 127 - x;
    const Ltop = 23 + Math.round(((x - 47) * 5) / 9);
    for (let L = Ltop - 1; L <= Ltop; L++) {
      bp.setL(px, L, b, LIMESTONE);
      bp.setL(px, L, b + 1, LIMESTONE);
    }
  }
}

function buildApseButtress(bp: Blueprint, pdeg: number): void {
  const thetaP = deg(pdeg);
  const dirx = Math.sin(thetaP);
  const dirz = Math.cos(thetaP);
  // pier body (polar footprint: r 16..20.3, tangential half-width 1.2)
  for (let z = 100; z <= 126; z++) {
    for (let x = 42; x <= 85; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      const r = Math.hypot(dx, dz);
      if (r < 15.8 || r > 20.4) continue;
      const theta = Math.atan2(dx, dz);
      const s = r * angDiff(theta, thetaP);
      if (Math.abs(s) > 1.25) continue;
      for (let L = 0; L <= 20; L++) bp.setL(x, L, z, STONE_BRICK);
      bp.setL(x, 21, z, LIMESTONE);
    }
  }
  // pinnacle around the pier centre (r = 18.2)
  const pcx = AXIS + 18.2 * dirx;
  const pcz = APSE_CZ + 18.2 * dirz;
  for (let z = Math.floor(pcz) - 3; z <= Math.floor(pcz) + 3; z++) {
    for (let x = Math.floor(pcx) - 3; x <= Math.floor(pcx) + 3; x++) {
      if (x < 0 || x >= SX || z < 0 || z >= SZ) continue;
      const oct = octagonMetric(x + 0.5 - pcx, z + 0.5 - pcz);
      if (oct <= 1.1) {
        for (let L = 22; L <= 26; L++) bp.setL(x, L, z, LIMESTONE);
      }
      for (let L = 27; L <= 31; L++) {
        const rl = Math.max(0.75, 1.6 * (32 - L) / 5);
        if (oct <= rl) bp.setL(x, L, z, SLATE);
      }
      if (oct <= 0.8) {
        bp.setL(x, 32, z, GOLD);
        bp.setL(x, 33, z, GOLD);
      }
    }
  }
  // flyer from pier toward the choir wall ring
  for (let z = 100; z <= 126; z++) {
    for (let x = 42; x <= 85; x++) {
      const dx = x + 0.5 - AXIS;
      const dz = z + 0.5 - APSE_CZ;
      const r = Math.hypot(dx, dz);
      if (r < 8.2 || r > 17.4) continue;
      const theta = Math.atan2(dx, dz);
      const s = r * angDiff(theta, thetaP);
      if (Math.abs(s) > 0.9) continue;
      const Ltop = 22 + Math.round(((17.4 - r) * 5) / 9.2);
      bp.setL(x, Ltop - 1, z, LIMESTONE);
      bp.setL(x, Ltop, z, LIMESTONE);
    }
  }
}

function buildButtresses(bp: Blueprint): void {
  for (const b of [...NAVE_BAYS, 90, 98]) {
    buildStraightButtress(bp, 44, b); // north
    buildStraightButtress(bp, 80, b); // south (mirror)
  }
  for (const p of [-54, -18, 18, 54]) buildApseButtress(bp, p);
}

// ---------------------------------------------------------------------------
// 9. West front: towers, central bay, rose window, Gallery of Kings
// ---------------------------------------------------------------------------

function buildTower(bp: Blueprint, tx0: number): void {
  const tx1 = tx0 + 13;
  const ix0 = tx0 + 2;
  const ix1 = tx0 + 11;
  const iz0 = 32;
  const iz1 = 41;
  const cx = tx0 + 7.0;
  const cz = 37.0;

  // ---- outer walls ----------------------------------------------------------
  bp.box(tx0, tx0 + 1, TOWER_Z0, TOWER_Z1, 0, L_TOWER_TOP, STONE_BRICK);
  bp.box(tx1 - 1, tx1, TOWER_Z0, TOWER_Z1, 0, L_TOWER_TOP, STONE_BRICK);
  bp.box(tx0, tx1, TOWER_Z0, TOWER_Z0 + 1, 0, L_TOWER_TOP, STONE_BRICK);
  bp.box(tx0, tx1, TOWER_Z1 - 1, TOWER_Z1, 0, L_TOWER_TOP, STONE_BRICK);

  // ---- hollow chambers + floors ---------------------------------------------
  bp.box(ix0, ix1, iz0, iz1, 1, 15, AIR);
  bp.box(ix0, ix1, iz0, iz1, 16, 16, STONE_BRICK);
  bp.box(ix0, ix1, iz0, iz1, 17, 33, AIR);
  bp.box(ix0, ix1, iz0, iz1, 34, 34, STONE_BRICK);
  bp.box(ix0, ix1, iz0, iz1, 35, 48, AIR);
  bp.box(tx0, tx1, TOWER_Z0, TOWER_Z1, L_TOWER_TOP, L_TOWER_TOP, STONE_BRICK); // roof deck

  // ---- limestone string courses and corner quoins ---------------------------
  for (const L of [13, 18, 33, 47]) {
    bp.box(tx0, tx1, TOWER_Z0, TOWER_Z0 + 1, L, L, LIMESTONE);
    bp.box(tx0, tx1, TOWER_Z1 - 1, TOWER_Z1, L, L, LIMESTONE);
    bp.box(tx0, tx0 + 1, TOWER_Z0, TOWER_Z1, L, L, LIMESTONE);
    bp.box(tx1 - 1, tx1, TOWER_Z0, TOWER_Z1, L, L, LIMESTONE);
  }
  for (const [qx, qz] of [
    [tx0 + 1, TOWER_Z0 + 1],
    [tx1 - 1, TOWER_Z0 + 1],
    [tx0 + 1, TOWER_Z1 - 1],
    [tx1 - 1, TOWER_Z1 - 1],
  ] as Array<[number, number]>) {
    for (let L = 1; L <= L_TOWER_TOP; L++) bp.setL(qx, L, qz, LIMESTONE);
  }

  // ---- blind arcade band on the west face (L 14..17) -------------------------
  for (let x = tx0 + 1; x <= tx1 - 1; x++) {
    bp.setL(x, 14, TOWER_Z0, LIMESTONE);
    bp.setL(x, 17, TOWER_Z0, LIMESTONE);
    const rel = x - tx0;
    bp.setL(x, 15, TOWER_Z0, rel % 2 === 0 ? LIMESTONE : SLATE);
    bp.setL(x, 16, TOWER_Z0, rel % 2 === 0 ? LIMESTONE : SLATE);
  }

  // ---- west portal ----------------------------------------------------------
  openingAlongX(bp, TOWER_Z0, TOWER_Z0 + 1, tx0 + 4, 6, 1, 6, 5, () => AIR);
  ringTrimAlongX(bp, TOWER_Z0, TOWER_Z0 + 1, tx0 + 4, 6, 1, 11);

  // ---- chamber door into the aisle (south wall of the tower) ----------------
  const doorStart = tx0 === TOWER_N_X0 ? 50 : 74;
  openingAlongX(bp, TOWER_Z1 - 1, TOWER_Z1, doorStart, 4, 1, 6, 3, () => AIR);
  ringTrimAlongX(bp, TOWER_Z1 - 1, TOWER_Z1, doorStart, 4, 1, 9);

  // ---- paired lancet windows (L 20..30) and open belfry lancets (L 36..46) --
  const outerFaceX: [number, number] = tx0 === TOWER_N_X0 ? [tx0, tx0 + 1] : [tx1 - 1, tx1];
  const innerFaceX: [number, number] = tx0 === TOWER_N_X0 ? [tx1 - 1, tx1] : [tx0, tx0 + 1];

  // west face
  for (const xs of [tx0 + 2, tx0 + 8]) {
    openingAlongX(bp, TOWER_Z0, TOWER_Z0 + 1, xs, 4, 20, 27, 3, (i, L) => glass4(i, L, 20));
    openingAlongX(bp, TOWER_Z0, TOWER_Z0 + 1, xs, 4, 36, 43, 3, () => AIR);
  }
  bp.box(tx0 + 2, tx0 + 5, TOWER_Z0, TOWER_Z0 + 1, 19, 19, LIMESTONE);
  bp.box(tx0 + 8, tx0 + 11, TOWER_Z0, TOWER_Z0 + 1, 19, 19, LIMESTONE);
  bp.box(tx0 + 2, tx0 + 5, TOWER_Z0, TOWER_Z0 + 1, 35, 35, LIMESTONE);
  bp.box(tx0 + 8, tx0 + 11, TOWER_Z0, TOWER_Z0 + 1, 35, 35, LIMESTONE);
  // outer side face (north face of north tower / south face of south tower)
  for (const zs of [32, 38]) {
    openingAlongZ(bp, outerFaceX[0], outerFaceX[1], zs, 4, 20, 27, 3, (i, L) => glass4(i, L, 20));
    openingAlongZ(bp, outerFaceX[0], outerFaceX[1], zs, 4, 36, 43, 3, () => AIR);
  }
  bp.box(outerFaceX[0], outerFaceX[1], 32, 35, 19, 19, LIMESTONE);
  bp.box(outerFaceX[0], outerFaceX[1], 38, 41, 19, 19, LIMESTONE);
  bp.box(outerFaceX[0], outerFaceX[1], 32, 35, 35, 35, LIMESTONE);
  bp.box(outerFaceX[0], outerFaceX[1], 38, 41, 35, 35, LIMESTONE);
  // inner side face (the counterpart, symmetric)
  for (const zs of [32, 38]) {
    openingAlongZ(bp, innerFaceX[0], innerFaceX[1], zs, 4, 20, 27, 3, (i, L) => glass4(i, L, 20));
    openingAlongZ(bp, innerFaceX[0], innerFaceX[1], zs, 4, 36, 43, 3, () => AIR);
  }
  bp.box(innerFaceX[0], innerFaceX[1], 32, 35, 19, 19, LIMESTONE);
  bp.box(innerFaceX[0], innerFaceX[1], 38, 41, 19, 19, LIMESTONE);
  bp.box(innerFaceX[0], innerFaceX[1], 32, 35, 35, 35, LIMESTONE);
  bp.box(innerFaceX[0], innerFaceX[1], 38, 41, 35, 35, LIMESTONE);

  // ---- bell in the belfry ---------------------------------------------------
  const bx0 = Math.floor(cx) - 2;
  const bz0 = Math.floor(cz) - 2;
  bp.box(bx0, bx0 + 3, bz0, bz0 + 3, 39, 42, GOLD);
  bp.box(bx0 + 1, bx0 + 2, bz0 + 1, bz0 + 2, 43, 46, GOLD);

  // ---- cornice, parapet, corner pinnacles -----------------------------------
  // cornice: one-block overhang ring around the tower at L=50
  bp.box(tx0 - 1, tx1 + 1, TOWER_Z0 - 1, TOWER_Z0 - 1, 50, 50, LIMESTONE);
  bp.box(tx0 - 1, tx1 + 1, TOWER_Z1 + 1, TOWER_Z1 + 1, 50, 50, LIMESTONE);
  bp.box(tx0 - 1, tx0 - 1, TOWER_Z0, TOWER_Z1, 50, 50, LIMESTONE);
  bp.box(tx1 + 1, tx1 + 1, TOWER_Z0, TOWER_Z1, 50, 50, LIMESTONE);
  // parapet ring on the tower footprint
  for (let z = TOWER_Z0; z <= TOWER_Z1; z++) {
    for (let x = tx0; x <= tx1; x++) {
      if (x !== tx0 && x !== tx1 && z !== TOWER_Z0 && z !== TOWER_Z1) continue;
      bp.setL(x, 51, z, STONE_BRICK);
      bp.setL(x, 52, z, STONE_BRICK);
      if ((x + z) % 2 === 0) bp.setL(x, 53, z, LIMESTONE);
    }
  }
  // corner pinnacles
  for (const [px, pz] of [
    [tx0, TOWER_Z0],
    [tx1, TOWER_Z0],
    [tx0, TOWER_Z1],
    [tx1, TOWER_Z1],
  ] as Array<[number, number]>) {
    for (let L = 51; L <= 56; L++) bp.setL(px, L, pz, LIMESTONE);
    for (let L = 57; L <= 61; L++) bp.setL(px, L, pz, SLATE);
    bp.setL(px, 62, pz, GOLD);
  }

  // ---- octagonal spire (L 51..78, steep and tall) ---------------------------
  for (let L = 51; L <= 78; L++) {
    const r = Math.max(0.75, 6.2 * (79 - L) / 28);
    for (let z = Math.floor(cz - 7); z <= Math.ceil(cz + 7); z++) {
      for (let x = Math.floor(cx - 7); x <= Math.ceil(cx + 7); x++) {
        const dx = x + 0.5 - cx;
        const dz = z + 0.5 - cz;
        const oct = octagonMetric(dx, dz);
        if (oct > r) continue;
        const rib = Math.abs(dx) < 0.6 || Math.abs(dz) < 0.6 || Math.abs(Math.abs(dx) - Math.abs(dz)) < 0.6;
        bp.setL(x, L, z, rib ? LIMESTONE : SLATE);
      }
    }
  }
  // gold orb + cross finial
  bp.box(Math.floor(cx) - 1, Math.floor(cx), Math.floor(cz) - 1, Math.floor(cz), 79, 80, GOLD);
  bp.box(Math.floor(cx) - 1, Math.floor(cx), Math.floor(cz) - 1, Math.floor(cz), 81, 85, GOLD);
  bp.box(Math.floor(cx) - 3, Math.floor(cx) + 2, Math.floor(cz) - 1, Math.floor(cz), 82, 82, GOLD);
}

function buildCentralBay(bp: Blueprint): void {
  const x0 = 56;
  const x1 = 71;
  // main wall (z 30..33) up to L=39
  bp.box(x0, x1, FACADE_Z0, FACADE_Z1, 0, 39, STONE_BRICK);

  // ---- central portal (x 61..66) ---------------------------------------------
  openingAlongX(bp, FACADE_Z0, FACADE_Z1, 61, 6, 1, 6, 5, () => AIR);
  ringTrimAlongX(bp, FACADE_Z0, FACADE_Z1, 61, 6, 1, 11);
  // second archivolt ring (exterior layer only)
  for (let L = 1; L <= 13; L++) {
    for (let x = 59; x <= 68; x++) {
      if (bp.getL(x, L, FACADE_Z0) !== STONE_BRICK) continue;
      const near =
        bp.getL(x + 1, L, FACADE_Z0) === LIMESTONE ||
        bp.getL(x - 1, L, FACADE_Z0) === LIMESTONE ||
        bp.getL(x, L + 1, FACADE_Z0) === LIMESTONE ||
        bp.getL(x, L - 1, FACADE_Z0) === LIMESTONE;
      if (near) bp.setL(x, L, FACADE_Z0, LIMESTONE);
    }
  }

  // ---- Gallery of Kings (L 14..17): projecting ledge + statues ---------------
  bp.box(x0, x1, FACADE_Z0 - 1, FACADE_Z0 - 1, 14, 14, LIMESTONE);
  bp.box(x0, x1, FACADE_Z0 - 1, FACADE_Z0 - 1, 17, 17, LIMESTONE);
  for (let x = x0; x <= x1; x++) {
    bp.setL(x, 14, FACADE_Z0, LIMESTONE);
    bp.setL(x, 17, FACADE_Z0, LIMESTONE);
    if (x >= 57 && x <= 70 && x % 2 === 1) {
      // statue
      bp.setL(x, 15, FACADE_Z0 - 1, LIMESTONE);
      bp.setL(x, 16, FACADE_Z0 - 1, LIMESTONE);
    } else if (x >= 57 && x <= 70) {
      // niche shadow behind the statues
      bp.setL(x, 15, FACADE_Z0, SLATE);
      bp.setL(x, 16, FACADE_Z0, SLATE);
    }
  }

  // ---- Great Rose Window (centre x=64, L=25, R=6.1) --------------------------
  const R = 6.1;
  for (let x = x0; x <= x1; x++) {
    for (let L = 18; L <= 33; L++) {
      const c = roseColor(x + 0.5 - AXIS, L - 25.0 + 0.5, R);
      if (c === null) continue;
      // The whole rose (glass + limestone tracery) is a 2-block-thick screen
      // flush with the exterior face, with the rear 2 blocks of wall opened away
      // so the same pattern reads from both the parvis and the narthex.
      bp.setL(x, L, FACADE_Z0, c);
      bp.setL(x, L, FACADE_Z0 + 1, c);
      bp.setL(x, L, FACADE_Z0 + 2, AIR);
      bp.setL(x, L, FACADE_Z0 + 3, AIR);
    }
  }

  // ---- upper string courses ---------------------------------------------------
  bp.box(x0, x1, FACADE_Z0, FACADE_Z0 + 1, 39, 39, LIMESTONE);

  // ---- Grande Galerie (L 40..45): open colonnade with back wall -------------
  bp.box(x0, x1, FACADE_Z0 - 1, FACADE_Z1, 40, 40, LIMESTONE); // gallery floor slab (overhang 1)
  bp.box(x0, x1, FACADE_Z0 + 2, FACADE_Z0 + 3, 41, 44, STONE_BRICK); // back wall
  for (let x = x0; x <= x1; x++) {
    if (x % 2 === 0) {
      bp.box(x, x, FACADE_Z0, FACADE_Z0 + 1, 41, 44, LIMESTONE); // column
    } else {
      bp.box(x, x, FACADE_Z0, FACADE_Z0 + 1, 41, 44, AIR); // opening
    }
  }
  bp.box(x0, x1, FACADE_Z0, FACADE_Z0 + 3, 45, 45, LIMESTONE); // cornice

  // ---- gable over the central bay (L 46..53) + gold cross --------------------
  for (let x = x0; x <= x1; x++) {
    const dist = Math.abs(x + 0.5 - AXIS);
    const top = 46 + Math.round(((8.5 - dist) * 7) / 8.5);
    for (let L = 46; L <= top; L++) {
      const id = L === top ? LIMESTONE : STONE_BRICK;
      bp.setL(x, L, FACADE_Z0, id);
      bp.setL(x, L, FACADE_Z0 + 1, id);
    }
  }
  // cross on the apex
  bp.box(63, 64, FACADE_Z0, FACADE_Z0 + 1, 53, 58, GOLD);
  bp.box(61, 66, FACADE_Z0, FACADE_Z0 + 1, 55, 55, GOLD);
}

function buildWestFront(bp: Blueprint): void {
  buildTower(bp, TOWER_N_X0);
  buildTower(bp, TOWER_S_X0);
  buildCentralBay(bp);
}

// ---------------------------------------------------------------------------
// 10. Crossing flèche (lantern tower, spire, bell, corner pinnacles)
// ---------------------------------------------------------------------------

function buildCrossingFleche(bp: Blueprint): void {
  const cx = AXIS;
  const cz = 83.0;

  for (let L = 44; L <= 57; L++) {
    for (let z = Math.floor(cz - 7); z <= Math.ceil(cz + 7); z++) {
      for (let x = Math.floor(cx - 7); x <= Math.ceil(cx + 7); x++) {
        const dx = x + 0.5 - cx;
        const dz = z + 0.5 - cz;
        const oct = octagonMetric(dx, dz);
        if (oct > (L === 57 ? 5.6 : 5.2)) continue;

        if (L === 57) {
          bp.setL(x, L, z, LIMESTONE); // cornice ring
          continue;
        }
        if (L <= 48) {
          bp.setL(x, L, z, SLATE); // skirt merging into the crossing roof
          continue;
        }
        // lantern level L 49..56: ring wall with 4 tall lancet openings
        const corner = Math.abs(Math.abs(dx) - Math.abs(dz)) < 0.6;
        const isWall = oct >= 4.3;
        let opening = false;
        if (isWall && L >= 50 && L <= 55) {
          if (dx > 0 && Math.abs(dz) <= 1.5) opening = true;
          if (dx < 0 && Math.abs(dz) <= 1.5) opening = true;
          if (dz > 0 && Math.abs(dx) <= 1.5) opening = true;
          if (dz < 0 && Math.abs(dx) <= 1.5) opening = true;
        }
        if (isWall) {
          bp.setL(x, L, z, corner ? LIMESTONE : opening ? AIR : SLATE);
        } else {
          bp.setL(x, L, z, AIR);
        }
      }
    }
  }
  // cornice underside fill at L=49 ring
  // bell suspended inside the lantern
  bp.box(62, 65, 81, 84, 50, 52, GOLD);
  bp.box(63, 64, 82, 83, 53, 56, GOLD);

  // ---- spire cone (L 58..95) -------------------------------------------------
  for (let L = 58; L <= 95; L++) {
    const r = Math.max(0.75, 5.0 * (96 - L) / 38);
    for (let z = Math.floor(cz - 6); z <= Math.ceil(cz + 6); z++) {
      for (let x = Math.floor(cx - 6); x <= Math.ceil(cx + 6); x++) {
        const dx = x + 0.5 - cx;
        const dz = z + 0.5 - cz;
        const oct = octagonMetric(dx, dz);
        if (oct > r) continue;
        const rib = Math.abs(dx) < 0.6 || Math.abs(dz) < 0.6 || Math.abs(Math.abs(dx) - Math.abs(dz)) < 0.6;
        bp.setL(x, L, z, rib ? LIMESTONE : SLATE);
      }
    }
  }
  // ---- gold orb + cross at the tip (L 96..102) -------------------------------
  bp.box(63, 64, 82, 83, 96, 102, GOLD);
  bp.box(60, 67, 82, 83, 98, 99, GOLD);

  // ---- four corner pinnacles on the crossing roof ---------------------------
  for (const [px, pz] of [
    [58.0, 77.0],
    [70.0, 77.0],
    [58.0, 89.0],
    [70.0, 89.0],
  ] as Array<[number, number]>) {
    for (let z = Math.floor(pz) - 2; z <= Math.floor(pz) + 2; z++) {
      for (let x = Math.floor(px) - 2; x <= Math.floor(px) + 2; x++) {
        const oct = octagonMetric(x + 0.5 - px, z + 0.5 - pz);
        if (oct <= 1.3) {
          for (let L = 40; L <= 49; L++) bp.setL(x, L, z, STONE_BRICK);
          bp.setL(x, 50, z, LIMESTONE);
        }
        for (let L = 51; L <= 57; L++) {
          const rl = Math.max(0.75, 1.6 * (58 - L) / 7);
          if (oct <= rl) bp.setL(x, L, z, SLATE);
        }
        if (oct <= 0.8) {
          bp.setL(x, 58, z, GOLD);
          bp.setL(x, 59, z, GOLD);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 11. Furnishings: sanctuary, altar, rood cross
// ---------------------------------------------------------------------------

function furnish(bp: Blueprint): void {
  // Apse sanctuary steps (circular predella)
  for (let z = 100; z <= 107; z++) {
    for (let x = 56; x <= 71; x++) {
      const r = Math.hypot(x + 0.5 - AXIS, z + 0.5 - APSE_CZ);
      if (r < 5.6) bp.setL(x, 1, z, LIMESTONE);
      if (r < 4.6) bp.setL(x, 2, z, LIMESTONE);
    }
  }
  // High altar: dressed stone table with a gold mensa
  bp.box(61, 66, 101, 102, 3, 3, LIMESTONE);
  bp.box(61, 66, 101, 102, 4, 4, GOLD);
  // Tall golden rood cross behind the altar (stands on the upper step)
  bp.box(63, 64, 104, 104, 3, 14, GOLD);
  bp.box(60, 67, 104, 104, 9, 10, GOLD);
  // A pair of golden candlesticks on the altar
  bp.setL(61, 5, 101, GOLD);
  bp.setL(66, 5, 101, GOLD);
}

// ---------------------------------------------------------------------------
// Public API: build the whole map
// ---------------------------------------------------------------------------

export interface CathedralStats {
  placed: number;
  byBlock: Record<string, number>;
}

export interface CathedralMap {
  seed: number;
  size: { x: number; y: number; z: number };
  blocks: Uint8Array;
  player: PlayerInfo;
  robots: RobotInfo[];
  stats: CathedralStats;
}

const CATHEDRAL_KIT: Record<string, number> = {
  wood_pickaxe: 1,
  planks: 32,
  stone_brick: 64,
  limestone: 32,
  slate: 32,
  glass_blue: 16,
  glass_red: 16,
  glass_gold: 8,
};

/** Builds the complete cathedral map (terrain + cathedral + player/robots). */
export function buildCathedralMap(seed: number = 1337, robotDefs: readonly RobotDef[] = ROBOT_DEFS): CathedralMap {
  const terrain = generateTerrain(seed, CATHEDRAL_SIZE, robotDefs);
  const before = new Uint8Array(terrain.blocks);
  const bp = new Blueprint(terrain.blocks);

  // 1. Hilltop plateau above the natural landscape (terrain heights <= 22 < G)
  reshapePlateau(bp);
  // 2. Grounds: paved parvis, cypress avenue, trees
  buildGrounds(bp);
  // 3. Floors
  buildFloors(bp);
  // 4. Aisles, arcade walls, triforium, clerestory
  buildNaveWalls(bp);
  // 5. Apse, ambulatory, chapels (their roofs are added here too)
  buildApse(bp);
  // 6. Transept: walls, windows, roses, portals, roof, gables
  buildTransept(bp);
  // 7. West front: towers, central bay, rose, Gallery of Kings, gables
  buildWestFront(bp);
  // 8. Vaults and ceilings (after the walls they rest on)
  buildVaults(bp);
  // 9. Straight roofs
  buildRoofs(bp);
  // 10. Buttresses
  buildButtresses(bp);
  // 11. Crossing flèche
  buildCrossingFleche(bp);
  // 12. Furnishings
  furnish(bp);

  // ---- Stats: every block cell changed relative to the natural terrain -----
  const byBlock: Record<string, number> = {};
  let placed = 0;
  for (let i = 0; i < bp.blocks.length; i++) {
    if (bp.blocks[i] === before[i]) continue;
    placed++;
    const name = BLOCKS[bp.blocks[i]]?.name ?? String(bp.blocks[i]);
    byBlock[name] = (byBlock[name] ?? 0) + 1;
  }

  // ---- Player + robots on the parvis, facing the west front ----------------
  // (map coordinates: the west front stands at map z = 30 + Z_OFF = 48)
  const player: PlayerInfo = {
    name: PLAYER_NAME,
    x: AXIS,
    y: G + 1,
    z: 4.5,
    yaw: Math.PI, // face +z (south) toward the cathedral
    pitch: 0.4, // look up at the west front and spires
    inventory: { ...CATHEDRAL_KIT },
  };

  const robotSpots: Array<{ x: number; z: number; facing: Facing }> = [
    { x: 58, z: 11, facing: "south" },
    { x: 70, z: 11, facing: "south" },
    { x: 64, z: 14, facing: "south" },
  ];
  const robots: RobotInfo[] = robotDefs.map((def, i) => {
    const spot = robotSpots[i % robotSpots.length];
    return {
      id: def.id,
      name: def.name,
      color: def.color,
      x: spot.x,
      y: G + 1,
      z: spot.z,
      facing: spot.facing,
      inventory: {},
    };
  });

  return {
    seed,
    size: { ...CATHEDRAL_SIZE },
    blocks: bp.blocks,
    player,
    robots,
    stats: { placed, byBlock },
  };
}

