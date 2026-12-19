/**
 * Deterministic "fake brain" for demos and tests that need no LLM.
 *
 * It executes a fixed wood-gathering plan through the REAL in-process MCP client so
 * every action exercises the MCP path (tools/list, tools/call, JSON tool results):
 *
 *   1. observe (radius 2, free)
 *   2. find the nearest log block to the robot
 *   3. walk (move_to, up to 4 calls) to a reachable standing column from which the
 *      log is within mining reach. The 4-neighbor columns of the log column are
 *      tried first (under the new standing-cell rule they are ground-level cells
 *      beneath the leaf canopy, reachable by walking under the leaves); only if none
 *      of them is reachable/useful are nearby columns around the trunk considered as
 *      a fallback, ordered by distance then N/E/S/W.
 *   4. mine the log and the logs stacked above it (up to 3 total)
 *   5. craft planks x1
 *   6. place up to 2 planks on neighbor columns' standing cells (facing column first)
 *
 * Progress is driven by world state + parsed tool results, so the same seed always
 * produces the same sequence of steps and the same reply.
 */
import {
  AIR,
  LOG,
  PLAYER_HALF_WIDTH,
  PLAYER_HEIGHT,
  PLAYER_PLACE_MARGIN,
  ROBOT_REACH,
  type Facing,
  type RobotInfo,
  type ToolResult,
} from "shared";
import type { IWorldSim, StepEvent, TokenUsage, TurnOutcome } from "../contracts.ts";
import { openInProcessMcp } from "../mcp/transport.ts";
import { NEIGHBOR_DIRS, findPath, standingY } from "../world/pathfind.ts";
import type { NeighborDir, PathWorld } from "../world/pathfind.ts";

interface Progress {
  arrived: boolean;
  stepsMoved: number;
  mined: number;
  crafted: number;
  placed: number;
}

interface LogPos {
  x: number;
  y: number;
  z: number;
}

interface Spot {
  x: number;
  z: number;
  y: number;
  pathLen: number;
  minable: number;
  log: LogPos;
}

const CANDIDATE_RADIUS = 3;

/** Offsets around a log column, nearest first; 4-neighbors come first (distSq 1), then clockwise from north. */
const CANDIDATE_OFFSETS: ReadonlyArray<{ dx: number; dz: number }> = (() => {
  const list: Array<{ dx: number; dz: number; distSq: number; angle: number }> = [];
  for (let dx = -CANDIDATE_RADIUS; dx <= CANDIDATE_RADIUS; dx++) {
    for (let dz = -CANDIDATE_RADIUS; dz <= CANDIDATE_RADIUS; dz++) {
      if (dx === 0 && dz === 0) continue;
      const raw = Math.atan2(dx, -dz);
      const angle = raw < 0 ? raw + Math.PI * 2 : raw;
      list.push({ dx, dz, distSq: dx * dx + dz * dz, angle });
    }
  }
  list.sort((a, b) => a.distSq - b.distSq || a.angle - b.angle || a.dx - b.dx || a.dz - b.dz);
  return list.map(({ dx, dz }) => ({ dx, dz }));
})();

/** The 4-neighbor columns of a log column, in N, E, S, W order (preferred approach). */
const ADJACENT_OFFSETS: ReadonlyArray<{ dx: number; dz: number }> = CANDIDATE_OFFSETS.filter(
  (o) => o.dx * o.dx + o.dz * o.dz === 1,
);

/** Wider fallback search around the log column (used only when no 4-neighbor works). */
const FALLBACK_OFFSETS: ReadonlyArray<{ dx: number; dz: number }> = CANDIDATE_OFFSETS.filter(
  (o) => o.dx * o.dx + o.dz * o.dz > 1,
);

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
}

function asTuple(v: unknown): [number, number, number] | null {
  if (Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number")) {
    return [v[0], v[1], v[2]];
  }
  return null;
}

function parseToolResult(text: string): ToolResult | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { ok?: unknown }).ok === "boolean" &&
      typeof (parsed as { cost?: unknown }).cost === "number"
    ) {
      return parsed as ToolResult;
    }
  } catch {
    // Not JSON.
  }
  return null;
}

function successSummary(tool: string, args: Record<string, unknown>, data: Record<string, unknown>): string {
  const posText = (v: unknown): string => {
    const t = asTuple(v);
    return t ? `(${t[0]},${t[1]},${t[2]})` : "(?)";
  };
  switch (tool) {
    case "move_to": {
      const moved = posText(data.moved_to);
      const left = typeof data.steps_left === "number" ? data.steps_left : 0;
      return left > 0 ? `moved to ${moved}, ${left} steps left` : `moved to ${moved}`;
    }
    case "mine":
      return `mined ${String(data.block ?? "block")} at ${posText(data.position)}`;
    case "craft":
      return `crafted ${String(data.recipe ?? "item")} x${String(data.count ?? 1)}`;
    case "place":
      return `placed ${String(data.placed ?? "block")} at ${posText(data.position)}`;
    case "say":
      return `said: ${typeof args.text === "string" ? args.text.trim() : ""}`;
    case "inventory":
      return "checked inventory";
    case "observe":
      return "observed surroundings";
    default:
      return "done";
  }
}

function facingFirstDirs(facing: Facing): NeighborDir[] {
  const first = NEIGHBOR_DIRS.find((d) => d.facing === facing);
  const rest = NEIGHBOR_DIRS.filter((d) => d.facing !== facing);
  return first ? [first, ...rest] : [...NEIGHBOR_DIRS];
}

function composeReply(p: Progress, aborted: boolean): string {
  const parts: string[] = [];
  if (p.arrived) parts.push(p.stepsMoved > 0 ? "Walked to the tree" : "Stood by the tree");
  if (p.mined > 0) parts.push(`mined ${p.mined} log${p.mined === 1 ? "" : "s"}`);
  if (p.crafted > 0) parts.push("crafted planks");
  if (p.placed > 0) parts.push(`placed ${p.placed} plank${p.placed === 1 ? "" : "s"}`);
  if (parts.length === 0) {
    if (aborted) return "Turn aborted.";
    if (p.stepsMoved > 0) return `Walked ${p.stepsMoved} step${p.stepsMoved === 1 ? "" : "s"} toward the tree.`;
    return "No actions taken.";
  }
  parts[0] = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  let sentence: string;
  if (parts.length === 1) sentence = `${parts[0]}.`;
  else if (parts.length === 2) sentence = `${parts[0]} and ${parts[1]}.`;
  else sentence = `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}.`;
  return aborted ? `${sentence} (stopped early)` : sentence;
}

/** All log blocks in the world, nearest to `robot` first (deterministic tie-break: y, z, x). */
function findLogsNearestFirst(world: IWorldSim, robot: RobotInfo): LogPos[] {
  const save = world.serialize();
  const { x: sx, y: sy, z: sz } = save.size;
  const blocks = save.blocks;
  const logs: Array<LogPos & { distSq: number }> = [];
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      const rowBase = sx * (z + sz * y);
      for (let x = 0; x < sx; x++) {
        if (blocks[rowBase + x] !== LOG) continue;
        const dx = x - robot.x;
        const dy = y - robot.y;
        const dz = z - robot.z;
        logs.push({ x, y, z, distSq: dx * dx + dy * dy + dz * dz });
      }
    }
  }
  logs.sort((a, b) => a.distSq - b.distSq || a.y - b.y || a.z - b.z || a.x - b.x);
  return logs.map(({ x, y, z }) => ({ x, y, z }));
}

/** Best reachable spot for `log` among the given offsets, or null if none qualifies. */
function bestSpotForOffsets(
  world: IWorldSim,
  size: { x: number; y: number; z: number },
  pathWorld: PathWorld,
  robot: RobotInfo,
  log: LogPos,
  offsets: ReadonlyArray<{ dx: number; dz: number }>,
): Spot | null {
  let best: Spot | null = null;
  for (const off of offsets) {
    const ax = log.x + off.dx;
    const az = log.z + off.dz;
    if (ax < 0 || ax >= size.x || az < 0 || az >= size.z) continue;
    if (pathWorld.isColumnBlocked(ax, az)) continue;
    // Standing cell = lowest valid two-cell gap with support below (ground level under
    // a leaf canopy; the canopy roof for a trunk column).
    const spotY = standingY(pathWorld, ax, az);
    if (spotY < 0) continue;
    const path = findPath(pathWorld, { x: robot.x, y: robot.y, z: robot.z }, { x: ax, z: az });
    if (!path.found) continue;

    // How many of the logs (target + stacked above, up to 3) are within mining reach from here?
    const chestX = ax + 0.5;
    const chestY = spotY + 1;
    const chestZ = az + 0.5;
    let minable = 0;
    for (let i = 0; i < 3; i++) {
      if (world.getBlock(log.x, log.y + i, log.z) !== LOG) break;
      const dist = Math.hypot(
        chestX - (log.x + 0.5),
        chestY - (log.y + i + 0.5),
        chestZ - (log.z + 0.5),
      );
      if (dist <= ROBOT_REACH + 1e-9) minable += 1;
    }
    if (minable < 1) continue;

    if (
      !best ||
      minable > best.minable ||
      (minable === best.minable && path.path.length < best.pathLen)
    ) {
      best = { x: ax, z: az, y: spotY, pathLen: path.path.length, minable, log };
    }
  }
  return best;
}

/**
 * Pick the best reachable standing column from which to mine `log`, or null if none is
 * reachable. The log column's 4-neighbors (N, E, S, W) are tried first; the wider
 * search around the trunk is only a fallback.
 */
function pickMiningSpot(
  world: IWorldSim,
  size: { x: number; y: number; z: number },
  pathWorld: PathWorld,
  robot: RobotInfo,
  log: LogPos,
): Spot | null {
  const adjacent = bestSpotForOffsets(world, size, pathWorld, robot, log, ADJACENT_OFFSETS);
  if (adjacent) return adjacent;
  return bestSpotForOffsets(world, size, pathWorld, robot, log, FALLBACK_OFFSETS);
}

/** Candidate placement cell on neighbor column (nx, nz): its standing cell if valid, else null. */
function candidatePlaceCell(
  world: IWorldSim,
  size: { x: number; y: number; z: number },
  robot: RobotInfo,
  nx: number,
  nz: number,
): { x: number; y: number; z: number } | null {
  if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z) return null;
  const cy = standingY({ size, getBlock: (x, y, z) => world.getBlock(x, y, z) }, nx, nz);
  if (cy < 0) return null;
  if (cy >= size.y) return null;
  if (world.getBlock(nx, cy, nz) !== AIR) return null;
  for (const r of world.getRobots()) {
    if (r.x === nx && r.z === nz && (r.y === cy || r.y + 1 === cy)) return null;
  }
  const p = world.getPlayer();
  const hw = PLAYER_HALF_WIDTH + PLAYER_PLACE_MARGIN;
  const overlapsPlayer =
    p.x - hw < nx + 1 &&
    p.x + hw > nx &&
    p.y < cy + 1 &&
    p.y + PLAYER_HEIGHT > cy &&
    p.z - hw < nz + 1 &&
    p.z + hw > nz;
  if (overlapsPlayer) return null;
  const dist = Math.hypot(
    robot.x + 0.5 - (nx + 0.5),
    robot.y + 1 - (cy + 0.5),
    robot.z + 0.5 - (nz + 0.5),
  );
  if (dist > ROBOT_REACH + 1e-9) return null;
  return { x: nx, y: cy, z: nz };
}

export async function runFakeTurn(opts: {
  world: IWorldSim;
  robotId: string;
  prompt: string;
  budget: number;
  onStep?: (step: StepEvent) => void;
  signal?: AbortSignal;
  /** Optional awaitable pause after each emitted step (pacing, supplied by the runner). */
  pause?: (step: StepEvent) => Promise<void> | void;
}): Promise<TurnOutcome> {
  const { world, robotId, budget, onStep, signal } = opts;
  const abortedNow = (): boolean => signal?.aborted === true;
  const emit = async (step: StepEvent): Promise<void> => {
    onStep?.(step);
    if (opts.pause) await opts.pause(step);
  };

  if (abortedNow()) {
    return { reply: "Turn aborted.", actionsUsed: 0, usage: emptyUsage() };
  }
  const initialRobot = world.getRobot(robotId);
  if (!initialRobot) throw new Error(`Unknown robot: ${robotId}`);

  const session = await openInProcessMcp(robotId, world);
  let actionsUsed = 0;
  let aborted = false;

  /** Call a tool through MCP, emit onStep, account cost. Returns null if aborted before the call. */
  const call = async (tool: string, args: Record<string, unknown>): Promise<ToolResult | null> => {
    if (abortedNow()) {
      aborted = true;
      return null;
    }
    const { text } = await session.callTool(tool, args);
    if (tool === "observe") {
      await emit({ tool, args, ok: true, cost: 0, summary: "observed surroundings" });
      return { ok: true, cost: 0, data: {} };
    }
    const result = parseToolResult(text);
    if (!result) {
      await emit({ tool, args, ok: false, cost: 0, summary: "failed: invalid tool output" });
      return { ok: false, cost: 0, error: { code: "BAD_ARGUMENT", message: "invalid tool output" } };
    }
    const summary = result.ok
      ? successSummary(tool, args, result.data)
      : `failed: ${result.error.message}`;
    const step: StepEvent = { tool, args, ok: result.ok, cost: result.cost, summary };
    if (tool === "say" && result.ok) {
      step.chat = typeof args.text === "string" ? args.text.trim() : "";
    }
    await emit(step);
    actionsUsed += result.cost;
    return result;
  };

  try {
    // ---- 1. observe --------------------------------------------------------
    const observed = await call("observe", { radius: 2 });
    if (!observed) {
      return { reply: composeReply(
        { arrived: false, stepsMoved: 0, mined: 0, crafted: 0, placed: 0 },
        true,
      ), actionsUsed, usage: emptyUsage() };
    }

    // ---- 2. nearest log ------------------------------------------------------
    const robot = world.getRobot(robotId) ?? initialRobot;
    const logs = findLogsNearestFirst(world, robot);
    if (logs.length === 0) {
      return { reply: "No trees found.", actionsUsed, usage: emptyUsage() };
    }

    // ---- 3. pick a reachable standing column near a log ----------------------
    const save = world.serialize();
    const size = save.size;
    const playerCol = { x: Math.floor(world.getPlayer().x), z: Math.floor(world.getPlayer().z) };
    const blockedCols = new Set<string>();
    for (const r of world.getRobots()) {
      if (r.id !== robotId) blockedCols.add(`${r.x},${r.z}`);
    }
    const pathWorld: PathWorld = {
      size,
      getBlock: (x, y, z) => world.getBlock(x, y, z),
      isColumnBlocked: (x, z) => (x === playerCol.x && z === playerCol.z) || blockedCols.has(`${x},${z}`),
    };

    let spot: Spot | null = null;
    for (const log of logs) {
      spot = pickMiningSpot(world, size, pathWorld, robot, log);
      if (spot) break;
    }
    if (!spot) {
      const nearest = logs[0];
      return {
        reply: `Found a log at (${nearest.x},${nearest.y},${nearest.z}) but no reachable spot to mine it from.`,
        actionsUsed,
        usage: emptyUsage(),
      };
    }
    const target = spot;
    const progress: Progress = { arrived: false, stepsMoved: 0, mined: 0, crafted: 0, placed: 0 };

    // ---- 4. walk to the chosen standing column (up to 4 move_to calls) ------
    if (robot.x === target.x && robot.z === target.z) {
      progress.arrived = true;
    } else {
      let moveError: string | null = null;
      for (let i = 0; i < 4; i++) {
        if (abortedNow()) {
          aborted = true;
          break;
        }
        if (actionsUsed >= budget) break;
        const res = await call("move_to", { x: target.x, z: target.z });
        if (!res) {
          aborted = true;
          break;
        }
        if (!res.ok) {
          moveError = res.error.message;
          break;
        }
        const data = res.data as Record<string, unknown>;
        if (Array.isArray(data.path)) progress.stepsMoved += data.path.length;
        if (data.arrived === true) {
          progress.arrived = true;
          break;
        }
        if (actionsUsed >= budget) break;
      }
      if (!progress.arrived) {
        let reply: string;
        if (aborted) reply = composeReply(progress, true);
        else if (moveError !== null) reply = `Could not reach the tree: ${moveError}`;
        else if (actionsUsed >= budget) {
          reply =
            progress.stepsMoved > 0
              ? `Walked ${progress.stepsMoved} step${progress.stepsMoved === 1 ? "" : "s"} toward the tree but ran out of actions.`
              : "Ran out of actions before reaching the tree.";
        } else reply = "Walked toward the tree but could not reach it within 4 moves.";
        return { reply, actionsUsed, usage: emptyUsage() };
      }
    }

    // ---- 5. mine the log and logs stacked above it (up to 3) ----------------
    if (!aborted) {
      for (let i = 0; i < 3; i++) {
        if (abortedNow()) {
          aborted = true;
          break;
        }
        if (actionsUsed >= budget) break;
        const tx = target.log.x;
        const ty = target.log.y + i;
        const tz = target.log.z;
        if (world.getBlock(tx, ty, tz) !== LOG) break;
        const res = await call("mine", { x: tx, y: ty, z: tz });
        if (!res) {
          aborted = true;
          break;
        }
        if (!res.ok) break;
        progress.mined += 1;
      }
    }

    // ---- 6. craft planks x1 --------------------------------------------------
    if (!aborted && actionsUsed < budget) {
      const res = await call("craft", { recipe: "planks", count: 1 });
      if (!res) {
        aborted = true;
      } else if (res.ok) {
        const data = res.data as Record<string, unknown>;
        progress.crafted = typeof data.count === "number" ? data.count : 1;
      }
    }

    // ---- 7. place up to 2 planks on neighbor columns ------------------------
    if (!aborted) {
      const afterCraft = world.getRobot(robotId);
      if (afterCraft && (afterCraft.inventory.planks ?? 0) >= 1) {
        const dirs = facingFirstDirs(afterCraft.facing);
        for (const dir of dirs) {
          if (progress.placed >= 2) break;
          if (abortedNow()) {
            aborted = true;
            break;
          }
          if (actionsUsed >= budget) break;
          const cur = world.getRobot(robotId);
          if (!cur || (cur.inventory.planks ?? 0) < 1) break;
          const nx = cur.x + dir.dx;
          const nz = cur.z + dir.dz;
          const cell = candidatePlaceCell(world, size, cur, nx, nz);
          if (!cell) continue;
          const res = await call("place", { x: cell.x, y: cell.y, z: cell.z, block: "planks" });
          if (!res) {
            aborted = true;
            break;
          }
          if (res.ok) progress.placed += 1;
        }
      }
    }

    return {
      reply: composeReply(progress, aborted),
      actionsUsed,
      usage: emptyUsage(),
    };
  } finally {
    await session.close();
  }
}
