/**
 * Server configuration: environment variables with documented defaults.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACTIONS_PER_TURN, DEFAULT_SEED, MOVE_MAX_STEPS, WS_PORT } from "shared";
import type { Config } from "./contracts.ts";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];

function parseEffort(raw: string | undefined): Effort {
  const v = raw?.trim().toLowerCase();
  return (EFFORTS as readonly string[]).includes(v ?? "") ? (v as Effort) : "medium";
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (raw === undefined) return fallback;
  const s = raw.trim();
  if (s === "") return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min || i > max) return fallback;
  return i;
}

/**
 * True when the Claude brain can find credentials: an explicit API key / auth token
 * in the environment, or an `ant auth login` profile directory at ~/.config/anthropic.
 */
export function hasAnthropicCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim() !== "") return true;
  if (typeof env.ANTHROPIC_AUTH_TOKEN === "string" && env.ANTHROPIC_AUTH_TOKEN.trim() !== "") return true;
  try {
    const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME.trim() : os.homedir();
    return fs.existsSync(path.join(home, ".config", "anthropic"));
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parseIntEnv(env.PORT, WS_PORT, 0, 65535);
  const model = env.ROBOT_MODEL?.trim() || "claude-opus-5-5";
  const effort = parseEffort(env.ROBOT_EFFORT);
  const actionsPerTurn = parseIntEnv(env.ACTIONS_PER_TURN, ACTIONS_PER_TURN, 1);
  const moveMaxSteps = parseIntEnv(env.MOVE_MAX_STEPS, MOVE_MAX_STEPS, 1);
  const maxRobots = parseIntEnv(env.MAX_ROBOTS, 3, 1);
  const dailyTurnCap = parseIntEnv(env.DAILY_TURN_CAP, 200, 0);
  const dbPath = env.DB_PATH?.trim() || "./data/robotcraft.db";
  const rawTracePath = env.TRACE_LOG_PATH;
  const traceLogPath =
    rawTracePath === undefined
      ? "./data/agent-traces.jsonl"
      : /^(?:off|none|false|0)$/i.test(rawTracePath.trim()) || rawTracePath.trim() === ""
        ? ""
        : rawTracePath.trim();
  const seed = parseIntEnv(env.WORLD_SEED, DEFAULT_SEED, Number.MIN_SAFE_INTEGER);
  const saveIntervalMs = parseIntEnv(env.SAVE_INTERVAL_MS, 5000, 1);

  const requestedBrain = env.BRAIN?.trim().toLowerCase() === "fake" ? "fake" : "claude";
  let brain: "claude" | "fake" = requestedBrain;
  let brainAutoFake = false;
  if (requestedBrain === "claude" && !hasAnthropicCredentials(env)) {
    brain = "fake";
    brainAutoFake = true;
  }

  const config: Config = {
    port,
    model,
    effort,
    actionsPerTurn,
    moveMaxSteps,
    maxRobots,
    dailyTurnCap,
    brain,
    dbPath,
    seed,
    saveIntervalMs,
    ...(traceLogPath ? { traceLogPath } : {}),
  };
  if (brainAutoFake) config.brainAutoFake = true;
  return config;
}
