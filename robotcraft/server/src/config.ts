/**
 * Server configuration: environment variables with documented defaults.
 *
 * By default, RobotCraft runs with the local open-weight models brain
 * (`BRAIN=local-models`) supporting any open-source model retrievable through
 * Ollama (or any OpenAI-compatible local server: vLLM, llama-server, LM Studio).
 * Set `BRAIN=fake` for the deterministic scripted demo brain, or `BRAIN=claude`
 * for the optional Claude API brain.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACTIONS_PER_TURN, DEFAULT_SEED, MOVE_MAX_STEPS, WS_PORT } from "shared";
import {
  DEFAULT_LOCAL_MODELS_BASE_URL,
  DEFAULT_LOCAL_MODELS_MAX_TOKENS,
  DEFAULT_LOCAL_MODELS_MODEL,
  DEFAULT_LOCAL_MODELS_TEMPERATURE,
  normalizeBaseUrl,
} from "./agent/localModels.ts";
import type { BrainKind, Config, LocalModelsConfig } from "./contracts.ts";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];

const LOCAL_EFFORTS = ["low", "medium", "high", "max"] as const;
type LocalEffort = (typeof LOCAL_EFFORTS)[number];

function parseEffort(raw: string | undefined): Effort {
  const v = raw?.trim().toLowerCase();
  return (EFFORTS as readonly string[]).includes(v ?? "") ? (v as Effort) : "medium";
}

function parseLocalReasoningEffort(raw: string | undefined): LocalEffort | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "xhigh") return "high";
  return (LOCAL_EFFORTS as readonly string[]).includes(v) ? (v as LocalEffort) : undefined;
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

function parseOptionalIntEnv(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return undefined;
  const i = Math.trunc(n);
  if (i < min || i > max) return undefined;
  return i;
}

function parseFloatEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const s = raw.trim();
  if (s === "") return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

function parseRequestedBrain(raw: string | undefined): BrainKind {
  const v = raw?.trim().toLowerCase();
  if (v === "fake") return "fake";
  if (v === "claude") return "claude";
  if (v === "local-models" || v === "local" || v === "ollama" || !v) return "local-models";
  return "local-models";
}

/**
 * True when the optional Claude brain can find credentials: an explicit API key /
 * auth token in the environment, or an `ant auth login` profile directory at
 * ~/.config/anthropic.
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
  const effort = parseEffort(env.ROBOT_EFFORT);
  const actionsPerTurn = parseIntEnv(env.ACTIONS_PER_TURN, ACTIONS_PER_TURN, 1);
  const moveMaxSteps = parseIntEnv(env.MOVE_MAX_STEPS, MOVE_MAX_STEPS, 1);
  const maxRobots = parseIntEnv(env.MAX_ROBOTS, 3, 1);
  const dailyTurnCap = parseIntEnv(env.DAILY_TURN_CAP, 200, 0);
  const dbPath = env.DB_PATH?.trim() || "./data/robotcraft.db";
  const seed = parseIntEnv(env.WORLD_SEED, DEFAULT_SEED, Number.MIN_SAFE_INTEGER);
  const saveIntervalMs = parseIntEnv(env.SAVE_INTERVAL_MS, 5000, 1);

  const localModel =
    env.LOCAL_MODELS_MODEL?.trim() ||
    env.OLLAMA_MODEL?.trim() ||
    env.ROBOT_MODEL?.trim() ||
    DEFAULT_LOCAL_MODELS_MODEL;
  const rawBaseUrl =
    env.LOCAL_MODELS_BASE_URL?.trim() ||
    env.OLLAMA_BASE_URL?.trim() ||
    env.OLLAMA_HOST?.trim() ||
    DEFAULT_LOCAL_MODELS_BASE_URL;
  const localBaseUrl = normalizeBaseUrl(rawBaseUrl);
  const localApiKey =
    env.LOCAL_MODELS_API_KEY?.trim() ||
    env.OLLAMA_API_KEY?.trim() ||
    "";
  const localTemperature = parseFloatEnv(
    env.LOCAL_MODELS_TEMPERATURE ?? env.OLLAMA_TEMPERATURE,
    DEFAULT_LOCAL_MODELS_TEMPERATURE,
    0,
    2,
  );
  const localMaxTokens = parseIntEnv(
    env.LOCAL_MODELS_MAX_TOKENS ?? env.OLLAMA_MAX_TOKENS,
    DEFAULT_LOCAL_MODELS_MAX_TOKENS,
    128,
    131072,
  );
  const localTimeoutMs = parseOptionalIntEnv(
    env.LOCAL_MODELS_TIMEOUT_MS ?? env.OLLAMA_TIMEOUT_MS,
    1000,
    900_000,
  );
  const localNumCtx = parseOptionalIntEnv(
    env.LOCAL_MODELS_NUM_CTX ?? env.OLLAMA_NUM_CTX,
    1024,
    1048576,
  );
  const localReasoningEffort = parseLocalReasoningEffort(
    env.LOCAL_MODELS_REASONING_EFFORT ?? env.OLLAMA_REASONING_EFFORT,
  );

  const localModels: LocalModelsConfig = {
    baseUrl: localBaseUrl,
    model: localModel,
    apiKey: localApiKey,
    temperature: localTemperature,
    maxTokens: localMaxTokens,
    ...(localTimeoutMs !== undefined ? { timeoutMs: localTimeoutMs } : {}),
    ...(localNumCtx !== undefined ? { numCtx: localNumCtx } : {}),
    ...(localReasoningEffort ? { reasoningEffort: localReasoningEffort } : {}),
  };

  const requestedBrain = parseRequestedBrain(env.BRAIN);
  let brain: BrainKind = requestedBrain;
  let brainAutoFake = false;
  if (requestedBrain === "claude" && !hasAnthropicCredentials(env)) {
    brain = "fake";
    brainAutoFake = true;
  }

  const claudeModel = env.ROBOT_MODEL?.trim() || "claude-opus-5-5";
  const model = brain === "local-models" ? localModels.model : claudeModel;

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
    localModels,
  };
  if (brainAutoFake) config.brainAutoFake = true;
  return config;
}
