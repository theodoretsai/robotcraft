/**
 * Seeded, deterministic terrain generation for RobotCraft.
 *
 * Layout (same as the design doc §4):
 *   - 3-octave hash-based value-noise fBm height map, h in [8, 22].
 *   - y = 0 bedrock; y = 1..h-3 stone; y = h-2..h-1 dirt; y = h grass (sand where h <= 10).
 *   - Random-walk ore veins replacing stone: ~240 coal_ore (y <= 12), ~110 iron_ore (y <= 8).
 *   - Spawn: nearest grass column to the center with a flat 7x7 footprint (height spread <= 1).
 *   - Trees: ~40 on grass, >= 5 columns apart, >= 5 columns from spawn, trunk 4-5 logs,
 *     leaf sphere of radius 2 around the top (clipped to world bounds).
 *   - Robots: on the nearest valid standing columns next to the player.
 *
 * No dependencies beyond `shared`, and no Math.random / Date: everything is derived from
 * the seed so tests and demos get identical worlds.
 */
import {
  AIR,
  BEDROCK,
  COAL_ORE,
  DIRT,
  GRASS,
  IRON_ORE,
  LEAVES,
  LOG,
  SAND,
  STARTER_INVENTORY,
  STONE,
  PLAYER_NAME,
  ROBOT_DEFS,
  WORLD_SIZE,
} from "shared";
import type { Facing, PlayerInfo, RobotDef, RobotInfo } from "shared";

export interface WorldSize {
  x: number;
  y: number;
  z: number;
}

export interface SpawnPoint {
  x: number;
  z: number;
  /** Terrain surface block y at the spawn column (grass for the default world). */
  surfaceY: number;
}

export interface GeneratedTerrain {
  seed: number;
  size: WorldSize;
  blocks: Uint8Array;
  player: PlayerInfo;
  robots: RobotInfo[];
  spawn: SpawnPoint;
  treeCount: number;
}

const TARGET_TREES = 40;
const TARGET_COAL_ORE = 240;
const TARGET_IRON_ORE = 110;
const COAL_MAX_Y = 12;
const IRON_MAX_Y = 8;
const MIN_HEIGHT = 8;
const MAX_HEIGHT = 22;
const TREE_MIN_SPACING = 5;
const TREE_SPAWN_CLEARANCE = 5;
const SPAWN_FOOTPRINT_HALF = 3; // 7x7
const ORE_REFERENCE_AREA = 128 * 128;

/** Robot spawn offsets relative to the player column, nearest first. */
export const ROBOT_SPAWN_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
  [2, 2],
  [-2, 2],
  [2, -2],
  [-2, -2],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

/** Small, fast seeded PRNG (mulberry32). Returns floats in [0, 1). */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mixSeed(seed: number, salt: number): number {
  let h = (seed | 0) ^ Math.imul(salt | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return h | 0;
}

/** Integer lattice hash -> [0, 1). */
export function hash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iz | 0, 0x165667b1) ^ (seed | 0)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Smooth 2D value noise in [0, 1]. */
export function valueNoise2D(x: number, z: number, seed: number): number {
  const x0 = Math.floor(x);
  const z0 = Math.floor(z);
  const u = fade(x - x0);
  const v = fade(z - z0);
  const a = hash2(x0, z0, seed);
  const b = hash2(x0 + 1, z0, seed);
  const c = hash2(x0, z0 + 1, seed);
  const d = hash2(x0 + 1, z0 + 1, seed);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

const OCTAVES: ReadonlyArray<{ freq: number; amp: number }> = [
  { freq: 1 / 32, amp: 1 },
  { freq: 1 / 16, amp: 0.5 },
  { freq: 1 / 8, amp: 0.25 },
];

/** 3-octave fBm height (floating point, before rounding/clamping). */
export function fbmHeight(x: number, z: number, seed: number): number {
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < OCTAVES.length; i++) {
    const oct = OCTAVES[i];
    const octSeed = mixSeed(seed, 0x100 + i * 7919);
    sum += oct.amp * valueNoise2D(x * oct.freq + i * 17.3, z * oct.freq - i * 9.7, octSeed);
    norm += oct.amp;
  }
  return sum / norm;
}

// ---------------------------------------------------------------------------
// Terrain generation
// ---------------------------------------------------------------------------

export function generateTerrain(
  seed: number,
  size: WorldSize = { x: WORLD_SIZE.x, y: WORLD_SIZE.y, z: WORLD_SIZE.z },
  robotDefs: readonly RobotDef[] = ROBOT_DEFS,
): GeneratedTerrain {
  const sx = size.x;
  const sy = size.y;
  const sz = size.z;
  if (!Number.isInteger(sx) || !Number.isInteger(sy) || !Number.isInteger(sz) || sx < 1 || sy < 1 || sz < 1) {
    throw new Error(`Invalid world size: ${sx}x${sy}x${sz}`);
  }

  const blocks = new Uint8Array(sx * sy * sz);
  const idx = (x: number, y: number, z: number): number => x + sx * (z + sz * y);

  // ---- 1. Height map ------------------------------------------------------
  const maxAllowed = Math.max(0, sy - 2);
  const hi = Math.min(MAX_HEIGHT, Math.max(0, maxAllowed));
  const lo = Math.min(MIN_HEIGHT, hi);
  const heights = new Int16Array(sx * sz);
  const terrainSeed = mixSeed(seed, 0x7e11a1);
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      const raw = fbmHeight(x, z, terrainSeed);
      const h = Math.max(lo, Math.min(hi, Math.round(lo + raw * (hi - lo))));
      heights[z * sx + x] = h;
    }
  }

  // ---- 2. Spawn column selection (before trees) ---------------------------
  const spawn = selectSpawnColumn(heights, sx, sz);

  // ---- 3. Fill columns ----------------------------------------------------
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      const h = heights[z * sx + x];
      for (let y = 0; y < sy; y++) {
        let id = AIR;
        if (y === 0) {
          id = BEDROCK;
        } else if (y === h) {
          if (h > 0) id = h <= 10 ? SAND : GRASS;
        } else if (y < h) {
          if (y <= h - 3) id = STONE;
          else id = DIRT; // h-2 and h-1
        }
        if (id !== AIR) blocks[idx(x, y, z)] = id;
      }
    }
  }

  // ---- 4. Ore veins -------------------------------------------------------
  const areaScale = (sx * sz) / ORE_REFERENCE_AREA;
  const oreRng = makeRng(mixSeed(seed, 0x0c0a1));
  const coalTarget = Math.round(TARGET_COAL_ORE * areaScale);
  const ironTarget = Math.round(TARGET_IRON_ORE * areaScale);
  carveOreVeins(blocks, sx, sy, sz, oreRng, COAL_ORE, coalTarget, COAL_MAX_Y);
  carveOreVeins(blocks, sx, sy, sz, oreRng, IRON_ORE, ironTarget, IRON_MAX_Y);

  // ---- 5. Trees -----------------------------------------------------------
  const treeRng = makeRng(mixSeed(seed, 0x7ee5));
  const treeTarget = Math.max(0, Math.round(TARGET_TREES * areaScale));
  const treeCount = placeTrees(blocks, heights, sx, sy, sz, spawn, treeRng, treeTarget);

  // ---- 6. Player + robots ------------------------------------------------
  const playerSurfaceY = heights[spawn.z * sx + spawn.x];
  const player: PlayerInfo = {
    name: PLAYER_NAME,
    x: spawn.x + 0.5,
    y: playerSurfaceY + 1,
    z: spawn.z + 0.5,
    yaw: 0,
    pitch: 0,
    inventory: { ...STARTER_INVENTORY },
  };
  const robots = spawnRobots(blocks, sx, sy, sz, spawn, robotDefs);

  return {
    seed,
    size: { x: sx, y: sy, z: sz },
    blocks,
    player,
    robots,
    spawn: { ...spawn, surfaceY: playerSurfaceY },
    treeCount,
  };
}

function selectSpawnColumn(heights: Int16Array, sx: number, sz: number): SpawnPoint {
  const cx = Math.floor(sx / 2);
  const cz = Math.floor(sz / 2);
  const fullFootprint = sx >= 7 && sz >= 7;
  const isGrassColumn = (x: number, z: number): boolean => heights[z * sx + x] > 10;

  const isFlat = (x: number, z: number): boolean => {
    let min = Infinity;
    let max = -Infinity;
    for (let dz = -SPAWN_FOOTPRINT_HALF; dz <= SPAWN_FOOTPRINT_HALF; dz++) {
      for (let dx = -SPAWN_FOOTPRINT_HALF; dx <= SPAWN_FOOTPRINT_HALF; dx++) {
        const nx = x + dx;
        const nz = z + dz;
        if (nx < 0 || nx >= sx || nz < 0 || nz >= sz) continue; // tiny worlds: clip footprint
        const h = heights[nz * sx + nx];
        if (h < min) min = h;
        if (h > max) max = h;
      }
    }
    return max - min <= 1;
  };

  let best: SpawnPoint | null = null;
  let bestDist = Infinity;
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      if (!isGrassColumn(x, z)) continue;
      if (fullFootprint) {
        if (
          x < SPAWN_FOOTPRINT_HALF ||
          x >= sx - SPAWN_FOOTPRINT_HALF ||
          z < SPAWN_FOOTPRINT_HALF ||
          z >= sz - SPAWN_FOOTPRINT_HALF
        ) {
          continue;
        }
      }
      if (!isFlat(x, z)) continue;
      const dist = (x - cx) * (x - cx) + (z - cz) * (z - cz);
      if (dist < bestDist) {
        bestDist = dist;
        best = { x, z, surfaceY: heights[z * sx + x] };
      }
    }
  }
  if (best) return best;
  // Fallback for pathological worlds (e.g. all sand): the grid center column.
  const fx = Math.max(0, Math.min(sx - 1, cx));
  const fz = Math.max(0, Math.min(sz - 1, cz));
  return { x: fx, z: fz, surfaceY: heights[fz * sx + fx] };
}

function carveOreVeins(
  blocks: Uint8Array,
  sx: number,
  sy: number,
  sz: number,
  rng: () => number,
  oreId: number,
  targetCount: number,
  maxY: number,
): number {
  if (targetCount <= 0) return 0;
  const limitY = Math.min(maxY, sy - 1);
  if (limitY < 1) return 0;
  let placed = 0;
  let attempts = 0;
  const maxAttempts = targetCount * 40 + 200;
  while (placed < targetCount && attempts < maxAttempts) {
    attempts += 1;
    let x = Math.floor(rng() * sx);
    let z = Math.floor(rng() * sz);
    let y = 1 + Math.floor(rng() * limitY);
    const veinLength = 3 + Math.floor(rng() * 6); // 3..8 cells
    for (let step = 0; step < veinLength && placed < targetCount; step++) {
      if (x >= 0 && x < sx && z >= 0 && z < sz && y >= 1 && y <= limitY) {
        const i = x + sx * (z + sz * y);
        if (blocks[i] === STONE) {
          blocks[i] = oreId;
          placed += 1;
        }
      }
      // Random walk to one of the 6 face neighbors, bouncing back inside the allowed region.
      const dir = Math.floor(rng() * 6);
      let dx = 0;
      let dy = 0;
      let dz = 0;
      if (dir === 0) dx = 1;
      else if (dir === 1) dx = -1;
      else if (dir === 2) dy = 1;
      else if (dir === 3) dy = -1;
      else if (dir === 4) dz = 1;
      else dz = -1;
      const nx = x + dx;
      const ny = y + dy;
      const nz = z + dz;
      x = nx < 0 || nx >= sx ? x - dx : nx;
      z = nz < 0 || nz >= sz ? z - dz : nz;
      if (ny < 1) y = 2 <= limitY ? 2 : 1;
      else if (ny > limitY) y = limitY - 1 >= 1 ? limitY - 1 : 1;
      else y = ny;
    }
  }
  return placed;
}

/**
 * Lowest standable cell y for a column (same rule as the simulation's standing cells):
 * the lowest y in [1, SY - 2] whose feet and head cells are air and whose support
 * block below is solid. Returns -1 if the column is not standable.
 */
function lowestStandableYIn(
  blocks: Uint8Array,
  sx: number,
  sy: number,
  sz: number,
  x: number,
  z: number,
): number {
  if (x < 0 || x >= sx || z < 0 || z >= sz) return -1;
  const at = (xx: number, yy: number, zz: number): number => blocks[xx + sx * (zz + sz * yy)];
  for (let y = 1; y <= sy - 2; y++) {
    if (at(x, y, z) !== AIR) continue;
    if (at(x, y + 1, z) !== AIR) continue;
    if (at(x, y - 1, z) === AIR) continue;
    return y;
  }
  return -1;
}

function placeTrees(
  blocks: Uint8Array,
  heights: Int16Array,
  sx: number,
  sy: number,
  sz: number,
  spawn: SpawnPoint,
  rng: () => number,
  target: number,
): number {
  const idx = (x: number, y: number, z: number): number => x + sx * (z + sz * y);
  const trees: Array<{ x: number; z: number }> = [];
  const maxAttempts = 30000;
  let attempts = 0;
  while (trees.length < target && attempts < maxAttempts) {
    attempts += 1;
    const x = Math.floor(rng() * sx);
    const z = Math.floor(rng() * sz);
    const h = heights[z * sx + x];
    if (h <= 10) continue; // beach/sand columns don't get trees
    if (h + 1 >= sy) continue;
    if (blocks[idx(x, h, z)] !== GRASS) continue;
    if (Math.max(Math.abs(x - spawn.x), Math.abs(z - spawn.z)) < TREE_SPAWN_CLEARANCE) continue;
    let tooClose = false;
    for (const t of trees) {
      if (Math.max(Math.abs(t.x - x), Math.abs(t.z - z)) < TREE_MIN_SPACING) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const trunkHeight = 4 + Math.floor(rng() * 2); // 4 or 5 logs
    let topY = h;
    for (let i = 1; i <= trunkHeight; i++) {
      const y = h + i;
      if (y >= sy) break;
      blocks[idx(x, y, z)] = LOG;
      topY = y;
    }

    // Leaf blob: sphere of radius 2 centered on the top log, clipped to bounds and
    // only filling air (so logs are never overwritten).
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx * dx + dy * dy + dz * dz > 4) continue;
          const lx = x + dx;
          const ly = topY + dy;
          const lz = z + dz;
          if (lx < 0 || lx >= sx || ly < 0 || ly >= sy || lz < 0 || lz >= sz) continue;
          const i = idx(lx, ly, lz);
          if (blocks[i] === AIR) blocks[i] = LEAVES;
        }
      }
    }
    trees.push({ x, z });
  }
  return trees.length;
}

function facingTowardPlayer(rx: number, rz: number, px: number, pz: number): Facing {
  const dx = px - rx;
  const dz = pz - rz;
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? "east" : "west";
  return dz >= 0 ? "south" : "north";
}

function spawnRobots(
  blocks: Uint8Array,
  sx: number,
  sy: number,
  sz: number,
  spawn: SpawnPoint,
  robotDefs: readonly RobotDef[],
): RobotInfo[] {
  const idx = (x: number, y: number, z: number): number => x + sx * (z + sz * y);
  const used = new Set<string>([`${spawn.x},${spawn.z}`]);
  const robots: RobotInfo[] = [];
  for (const def of robotDefs) {
    for (const [ox, oz] of ROBOT_SPAWN_OFFSETS) {
      const rx = spawn.x + ox;
      const rz = spawn.z + oz;
      if (rx < 0 || rx >= sx || rz < 0 || rz >= sz) continue;
      const key = `${rx},${rz}`;
      if (used.has(key)) continue;
      // Stand on the column's lowest standable cell (ground level under any leaves).
      const y = lowestStandableYIn(blocks, sx, sy, sz, rx, rz);
      if (y < 0) continue;
      // Clear any non-air blocks at the feet + head cells (already air for a valid gap).
      blocks[idx(rx, y, rz)] = AIR;
      blocks[idx(rx, y + 1, rz)] = AIR;
      used.add(key);
      robots.push({
        id: def.id,
        name: def.name,
        color: def.color,
        x: rx,
        y,
        z: rz,
        facing: facingTowardPlayer(rx, rz, spawn.x, spawn.z),
        inventory: {},
      });
      break;
    }
  }
  return robots;
}
