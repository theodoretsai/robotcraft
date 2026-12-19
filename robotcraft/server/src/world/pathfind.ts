/**
 * A* pathfinding over robot standing cells.
 *
 * Every column (x, z) has a standing cell at the LOWEST y in [1, SY - 2] such that
 * cells (x, y, z) and (x, y + 1, z) are non-solid and (x, y - 1, z) is solid — i.e.
 * the lowest two-cell-high gap with solid ground underneath. Ground columns under a
 * tree's leaf canopy are therefore standable at ground level (robots walk beneath
 * the leaves), while a tree trunk column's lowest standing cell is on the canopy
 * roof, which is unreachable from the ground and so acts as a one-column obstacle.
 *
 * A step from column A (at standing height y) to an adjacent 4-neighbor column B
 * (standing height y') is allowed when:
 *   - y' - y <= 1 (step up at most one block; any drop is allowed),
 *   - cells (x', y', z') and (x', y' + 1, z') are non-solid,
 *   - the neighbor column is in bounds, standable, and not blocked by another robot
 *     or the player.
 *
 * Neighbors are explored in the fixed order N, E, S, W. Ties in the A* open set are
 * broken deterministically (lower f, then lower h, then insertion order).
 */
import { BLOCKS } from "shared";
import type { Facing } from "shared";

export interface PathSize {
  x: number;
  y: number;
  z: number;
}

export interface PathWorld {
  size: PathSize;
  getBlock(x: number, y: number, z: number): number;
  /** True if column (x, z) is impassable (occupied by another robot or the player). */
  isColumnBlocked(x: number, z: number): boolean;
}

export interface PathStart {
  x: number;
  y: number;
  z: number;
}

export interface PathGoal {
  x: number;
  z: number;
}

export type PathResult =
  | { found: true; path: [number, number, number][] }
  | { found: false; path: [] };

export interface NeighborDir {
  dx: number;
  dz: number;
  facing: Facing;
}

/** Fixed exploration order for A*: N, E, S, W. */
export const NEIGHBOR_DIRS: readonly NeighborDir[] = [
  { dx: 0, dz: -1, facing: "north" },
  { dx: 1, dz: 0, facing: "east" },
  { dx: 0, dz: 1, facing: "south" },
  { dx: -1, dz: 0, facing: "west" },
];

export function facingFromDelta(dx: number, dz: number): Facing | null {
  for (const dir of NEIGHBOR_DIRS) {
    if (dir.dx === dx && dir.dz === dz) return dir.facing;
  }
  return null;
}

export function isSolidId(id: number): boolean {
  const def = BLOCKS[id];
  return def !== undefined && def.solid === true;
}

/**
 * The standing cell y for column (x, z): the LOWEST y in [1, SY - 2] where the feet
 * cell (x, y, z) and the head cell (x, y + 1, z) are non-solid and the support block
 * below (x, y - 1, z) is solid. Returns -1 if the column is not standable (no such
 * y, e.g. an all-air column) or is out of bounds.
 */
export function standingY(
  world: { size: PathSize; getBlock(x: number, y: number, z: number): number },
  x: number,
  z: number,
): number {
  const { x: sx, y: sy, z: sz } = world.size;
  if (x < 0 || x >= sx || z < 0 || z >= sz) return -1;
  const maxY = sy - 2;
  for (let y = 1; y <= maxY; y++) {
    if (isSolidId(world.getBlock(x, y, z))) continue;
    if (isSolidId(world.getBlock(x, y + 1, z))) continue;
    if (!isSolidId(world.getBlock(x, y - 1, z))) continue;
    return y;
  }
  return -1;
}

interface OpenNode {
  key: number;
  x: number;
  y: number;
  z: number;
  g: number;
  h: number;
  f: number;
  seq: number;
}

function nodeLess(a: OpenNode, b: OpenNode): boolean {
  if (a.f !== b.f) return a.f < b.f;
  if (a.h !== b.h) return a.h < b.h;
  return a.seq < b.seq;
}

class MinHeap {
  private items: OpenNode[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: OpenNode): void {
    const a = this.items;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!nodeLess(a[i], a[p])) break;
      const tmp = a[i];
      a[i] = a[p];
      a[p] = tmp;
      i = p;
    }
  }

  pop(): OpenNode | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop() as OpenNode;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && nodeLess(a[l], a[m])) m = l;
        if (r < a.length && nodeLess(a[r], a[m])) m = r;
        if (m === i) break;
        const tmp = a[i];
        a[i] = a[m];
        a[m] = tmp;
        i = m;
      }
    }
    return top;
  }
}

/**
 * Find the shortest path from `start` (a robot's current feet cell) to the standing cell
 * of `goal` column. Returns the FULL path excluding the start cell, ending at the goal
 * column's standing cell. Callers decide how many steps to actually take.
 */
export function findPath(world: PathWorld, start: PathStart, goal: PathGoal, maxExpansions?: number): PathResult {
  const { x: sx, z: sz } = world.size;
  const keyOf = (x: number, z: number): number => x + sx * z;
  const inBounds = (x: number, z: number): boolean => x >= 0 && x < sx && z >= 0 && z < sz;

  if (!inBounds(start.x, start.z) || !inBounds(goal.x, goal.z)) return { found: false, path: [] };
  if (start.x === goal.x && start.z === goal.z) return { found: true, path: [] };
  if (world.isColumnBlocked(goal.x, goal.z)) return { found: false, path: [] };
  if (standingY(world, goal.x, goal.z) < 0) return { found: false, path: [] };

  const standCache = new Map<number, number>();
  const standOf = (x: number, z: number): number => {
    const k = keyOf(x, z);
    let s = standCache.get(k);
    if (s === undefined) {
      s = standingY(world, x, z);
      standCache.set(k, s);
    }
    return s;
  };

  const startKey = keyOf(start.x, start.z);
  const goalKey = keyOf(goal.x, goal.z);
  const startH = Math.abs(start.x - goal.x) + Math.abs(start.z - goal.z);

  const gScore = new Map<number, number>([[startKey, 0]]);
  const cameFrom = new Map<number, number>();
  const settled = new Set<number>();
  const heap = new MinHeap();
  let seq = 0;

  heap.push({ key: startKey, x: start.x, y: start.y, z: start.z, g: 0, h: startH, f: startH, seq: seq++ });
  const expansionLimit = maxExpansions ?? sx * sz + 1;
  let expansions = 0;

  while (heap.size > 0) {
    const cur = heap.pop() as OpenNode;
    if (cur.g !== gScore.get(cur.key)) continue;
    if (settled.has(cur.key)) continue;
    settled.add(cur.key);

    if (cur.key === goalKey) {
      const cols: [number, number][] = [];
      let k = goalKey;
      while (k !== startKey) {
        const x = k % sx;
        const z = (k - x) / sx;
        cols.push([x, z]);
        const parent = cameFrom.get(k);
        if (parent === undefined) return { found: false, path: [] };
        k = parent;
      }
      cols.reverse();
      const path: [number, number, number][] = cols.map(([x, z]) => [x, standOf(x, z), z]);
      return { found: true, path };
    }

    expansions += 1;
    if (expansions > expansionLimit) break;

    for (const dir of NEIGHBOR_DIRS) {
      const nx = cur.x + dir.dx;
      const nz = cur.z + dir.dz;
      if (!inBounds(nx, nz)) continue;
      if (world.isColumnBlocked(nx, nz)) continue;
      const ny = standOf(nx, nz);
      if (ny < 0) continue; // column is not standable
      if (ny - cur.y > 1) continue; // can step up at most 1; any drop allowed
      if (isSolidId(world.getBlock(nx, ny, nz))) continue;
      if (isSolidId(world.getBlock(nx, ny + 1, nz))) continue;
      const nk = keyOf(nx, nz);
      if (settled.has(nk)) continue;
      const ng = cur.g + 1;
      const prevG = gScore.get(nk);
      if (prevG !== undefined && ng >= prevG) continue;
      gScore.set(nk, ng);
      cameFrom.set(nk, cur.key);
      const nh = Math.abs(nx - goal.x) + Math.abs(nz - goal.z);
      heap.push({ key: nk, x: nx, y: ny, z: nz, g: ng, h: nh, f: ng + nh, seq: seq++ });
    }
  }

  return { found: false, path: [] };
}
