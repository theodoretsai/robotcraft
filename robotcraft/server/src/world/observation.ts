/**
 * Human-readable observation text for the `observe` tool.
 *
 * Format (absolute coordinates, fixed-width columns, aligned grid):
 *
 *   SELF robot_1 @ (66, 9, 61) facing west(-x) | tool_tier: 1 (wood_pickaxe)
 *   INVENTORY: log x3, planks x4
 *   SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 2:
 *             x=64   x=65   x=66   x=67   x=68
 *     z=59    G@9    G@9    G@10   G@10   G@9
 *     ...
 *   LEGEND: G=grass D=dirt ...
 *   NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).
 *   ROBOTS: Bolt @ (68, 9, 60)
 *   PLAYERS: Alex @ (64, 9, 60), 2 blocks away
 *
 * Each column shows its topmost NON-LEAF block (`<letter>@<y>`) so tree trunks and
 * the ground beneath a canopy stay visible; a trailing `*` marks columns that have
 * leaves above the shown block (e.g. `G@18*`, `L@22*`). The observing robot's own
 * column is rendered as `@<y>` (same non-leaf top, with `*` if leaves are overhead).
 * A column that contains nothing but leaves shows `V@<topLeafY>*`.
 */
import {
  AIR,
  BLOCKS,
  FACING_LABEL,
  LEAVES,
  OBSERVE_DEFAULT_RADIUS,
  OBSERVE_MAX_RADIUS,
  PLAYER_OBSERVE_RADIUS,
  toolTier,
  toolTierLabel,
} from "shared";
import type { PlayerInfo, RobotInfo } from "shared";

export interface ObservationWorld {
  size: { x: number; y: number; z: number };
  getBlock(x: number, y: number, z: number): number;
  /** The observing robot. */
  robot: RobotInfo;
  /** All robots in the world (including the observing robot). */
  robots: RobotInfo[];
  player: PlayerInfo;
}

/** Fixed-width grid layout constants. Tokens are left-aligned inside each column. */
export const OBS_LABEL_WIDTH = 10;
export const OBS_COL_WIDTH = 7;
export const OBS_SURFACE_PREFIX = "SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius ";
export const OBS_LEAVES_NOTE =
  "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).";

export function clampObserveRadius(radius: number): number {
  if (typeof radius !== "number" || Number.isNaN(radius)) return OBSERVE_DEFAULT_RADIUS;
  const floored = Math.floor(radius);
  if (floored === Infinity) return OBSERVE_MAX_RADIUS;
  return Math.max(1, Math.min(OBSERVE_MAX_RADIUS, floored));
}

function formatInventory(robot: RobotInfo): string {
  const entries = Object.entries(robot.inventory)
    .filter(([, count]) => count > 0)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]; // count desc
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; // then name asc
    });
  if (entries.length === 0) return "INVENTORY: (none)";
  return `INVENTORY: ${entries.map(([name, count]) => `${name} x${count}`).join(", ")}`;
}

interface ColumnScan {
  /** Topmost non-leaf, non-air block y (or -1 if the column has none). */
  nonLeafY: number;
  nonLeafId: number;
  /** Topmost leaves y (or -1 if the column has no leaves). */
  topLeafY: number;
}

function scanColumn(world: ObservationWorld, x: number, z: number): ColumnScan {
  const { y: sy } = world.size;
  let nonLeafY = -1;
  let nonLeafId = AIR;
  let topLeafY = -1;
  for (let y = sy - 1; y >= 0; y--) {
    const id = world.getBlock(x, y, z);
    if (id === AIR) continue;
    if (id === LEAVES) {
      if (topLeafY < 0) topLeafY = y;
    } else if (nonLeafY < 0) {
      nonLeafY = y;
      nonLeafId = id;
    }
  }
  return { nonLeafY, nonLeafId, topLeafY };
}

export function formatObservation(world: ObservationWorld, radiusInput: number): string {
  const radius = clampObserveRadius(radiusInput);
  const robot = world.robot;
  const { x: sx, y: sy, z: sz } = world.size;
  const lines: string[] = [];

  // ---- Header -------------------------------------------------------------
  const tier = toolTier(robot.inventory);
  lines.push(
    `SELF ${robot.id} @ (${robot.x}, ${robot.y}, ${robot.z}) facing ${FACING_LABEL[robot.facing]} | tool_tier: ${toolTierLabel(tier)}`,
  );
  lines.push(formatInventory(robot));

  // ---- Surface grid -------------------------------------------------------
  lines.push(`${OBS_SURFACE_PREFIX}${radius}:`);

  const xs: number[] = [];
  for (let dx = -radius; dx <= radius; dx++) xs.push(robot.x + dx);
  const headerCells = xs.map((x) => `x=${x}`.padEnd(OBS_COL_WIDTH)).join("").trimEnd();
  lines.push(" ".repeat(OBS_LABEL_WIDTH) + headerCells);

  const presentLetters = new Set<string>();
  let anyStar = false;
  for (let dz = -radius; dz <= radius; dz++) {
    const z = robot.z + dz;
    const rowCells: string[] = [];
    for (let dx = -radius; dx <= radius; dx++) {
      const x = robot.x + dx;
      let token: string;
      if (x < 0 || x >= sx || z < 0 || z >= sz) {
        token = "--";
      } else {
        const col = scanColumn(world, x, z);
        const isSelf = x === robot.x && z === robot.z;
        if (col.nonLeafY >= 0) {
          const def = BLOCKS[col.nonLeafId];
          const letter = def ? def.letter : "?";
          const hasLeavesAbove = col.topLeafY > col.nonLeafY;
          if (isSelf) {
            token = hasLeavesAbove ? `@${col.nonLeafY}*` : `@${col.nonLeafY}`;
          } else {
            presentLetters.add(letter);
            token = hasLeavesAbove ? `${letter}@${col.nonLeafY}*` : `${letter}@${col.nonLeafY}`;
          }
          if (hasLeavesAbove) anyStar = true;
        } else if (col.topLeafY >= 0) {
          // Nothing but leaves in this column (rare): show the top leaf.
          const leafLetter = BLOCKS[LEAVES]?.letter ?? "V";
          token = `${leafLetter}@${col.topLeafY}*`;
          anyStar = true;
        } else if (isSelf) {
          token = "@-";
        } else {
          token = "--";
        }
      }
      rowCells.push(token.padEnd(OBS_COL_WIDTH));
    }
    const label = `  z=${z}`.padEnd(OBS_LABEL_WIDTH);
    lines.push((label + rowCells.join("")).trimEnd());
  }

  // ---- Legend (block-id order, only non-leaf letters present) -------------
  const legend: string[] = [];
  for (const def of BLOCKS) {
    if (def.id === AIR || def.id === LEAVES) continue;
    if (presentLetters.has(def.letter)) legend.push(`${def.letter}=${def.name}`);
  }
  lines.push(`LEGEND: ${legend.length > 0 ? legend.join(" ") : "(none)"}`);

  // ---- Star note (only when some column has leaves overhead) --------------
  if (anyStar) lines.push(OBS_LEAVES_NOTE);

  // ---- Nearby robots (Chebyshev column distance) --------------------------
  const others = world.robots.filter(
    (r) =>
      r.id !== robot.id &&
      Math.max(Math.abs(r.x - robot.x), Math.abs(r.z - robot.z)) <= PLAYER_OBSERVE_RADIUS,
  );
  lines.push(
    `ROBOTS: ${others.length > 0 ? others.map((r) => `${r.name} @ (${r.x}, ${r.y}, ${r.z})`).join(", ") : "(none)"}`,
  );

  // ---- Nearby player ------------------------------------------------------
  const pcolX = Math.floor(world.player.x);
  const pcolY = Math.floor(world.player.y);
  const pcolZ = Math.floor(world.player.z);
  const cheb = Math.max(Math.abs(pcolX - robot.x), Math.abs(pcolZ - robot.z));
  if (cheb <= PLAYER_OBSERVE_RADIUS) {
    const blocksAway = Math.round(Math.hypot(robot.x - pcolX, robot.z - pcolZ));
    lines.push(`PLAYERS: ${world.player.name} @ (${pcolX}, ${pcolY}, ${pcolZ}), ${blocksAway} blocks away`);
  } else {
    lines.push("PLAYERS: (none)");
  }

  return lines.join("\n");
}
