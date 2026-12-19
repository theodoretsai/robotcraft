/**
 * The robot brain loop (design doc §7).
 *
 * runClaudeTurn():
 *   open an MCP session bound to the robot -> list tools -> build first user
 *   message -> loop { Claude call -> execute tool_use blocks sequentially
 *   through MCP -> feed tool_results back } until Claude stops calling tools,
 *   the action budget is spent (then one forced-summary call with
 *   tool_choice "none"), a refusal occurs, or the turn is aborted.
 *
 * Never throws: every failure is turned into a clean TurnOutcome reply; actions
 * already applied stay applied (no rollback). The MCP session is always closed.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  ASK_ROBOT_BUDGET,
  MAX_ASKS_PER_TURN,
  MAX_TEAMMATE_ACTIONS_PER_TURN,
  OBSERVE_DEFAULT_RADIUS,
  makeError,
  makeOk,
  parseToolArgs,
} from "shared";
import type {
  IWorldSim,
  McpSession,
  RunTurnFn,
  RunTurnOptions,
  StepEvent,
  TokenUsage,
  TurnOutcome,
} from "../contracts.ts";
import { callClaude, createAnthropicClient } from "./claude.ts";
import {
  DEFAULT_LOCAL_MODELS_BASE_URL,
  DEFAULT_LOCAL_MODELS_MAX_TOKENS,
  DEFAULT_LOCAL_MODELS_MODEL,
  DEFAULT_LOCAL_MODELS_TEMPERATURE,
  LocalModelsApiError,
  LocalModelsConnectionError,
  buildPromptModeToolsAddendum,
  callLocalModel,
  createLocalModelsClient,
  isToolsUnsupportedError,
} from "./localModels.ts";
import type { LocalModelsClient, OpenAiMessage } from "./localModels.ts";
import { buildFirstUserMessage, buildSystemPrompt } from "./prompt.ts";
import {
  buildLocalFirstUserMessage,
  buildLocalSystemPrompt,
  computeCraftableHints,
  extractNearbyResourceHints,
} from "./skillset.ts";
import { summarizeToolResult, toAnthropicTools, toOpenAiTools, toolResultBlock } from "./tools.ts";

const BUDGET_EXHAUSTED_RESULT = JSON.stringify(
  makeError("BUDGET_EXHAUSTED", "Action budget exhausted; no more actions this turn."),
);

const SUMMARY_PROMPT =
  "Action budget reached. Summarize what you accomplished and what remains in one or two sentences.";

function zeroUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
}

/**
 * Pause after an action so robots visibly take time to act (movement tween at
 * 6 cells/s in the client, ~0.5-0.9 s action animations). Applied on top of any
 * LLM latency; bounded so fast brains (the scripted demo brain) still play out
 * as a watchable sequence instead of finishing in one burst.
 */
export function stepPauseMs(step: Pick<StepEvent, "tool" | "ok">): number {
  if (!step.ok) return 350;
  switch (step.tool) {
    case "move_to":
      return 900;
    case "mine":
      return 900;
    case "place":
      return 600;
    case "craft":
      return 800;
    case "say":
      return 500;
    case "observe":
      return 250;
    case "inventory":
      return 200;
    case "ask_robot":
      return 400;
    default:
      return 400;
  }
}

/** Output token ceiling per LLM call. Adaptive thinking counts toward it, so leave room for planning. */
const MAX_TOKENS_PER_CALL = 64000;

function truncate(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function emptyReplyFallback(stopReason: string, used: number, budget: number): string {
  if (stopReason === "max_tokens") {
    return "I ran out of output room while thinking that through — please break the task into smaller, more specific steps.";
  }
  if (used > 0) {
    return `I used ${used} of ${budget} actions this turn but did not write a summary.`;
  }
  return "I didn't do anything this turn — could you rephrase, or break the task into smaller, more specific steps?";
}

function paceScaleOf(opts: RunTurnOptions): number {
  const v = opts.paceScale;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 1;
}

/** Sleep that resolves early when the abort signal fires. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function addUsage(total: TokenUsage, u: TokenUsage | undefined | null): void {
  if (!u) return;
  if (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens)) total.inputTokens += u.inputTokens;
  if (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens)) total.outputTokens += u.outputTokens;
  if (typeof u.cacheReadTokens === "number" && Number.isFinite(u.cacheReadTokens)) total.cacheReadTokens += u.cacheReadTokens;
}

/** Open the in-process MCP server bound to one robot (lazy import keeps tests independent). */
async function openMcpSession(robotId: string, world: IWorldSim): Promise<McpSession> {
  const transport = await import("../mcp/transport.ts");
  return transport.openInProcessMcp(robotId, world);
}

/** Tool call arguments: Anthropic uses `input`; accept `arguments` too for alternate shapes. */
function extractToolArgs(call: any): Record<string, unknown> {
  const raw = call?.arguments ?? call?.input ?? {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function safeStep(cb: ((step: StepEvent) => void) | undefined, step: StepEvent): void {
  if (!cb) return;
  try {
    cb(step);
  } catch (err) {
    console.error("[runner] onStep hook failed:", err);
  }
}

interface ErrorInfo {
  reply: string;
  error: string;
  log: boolean;
}

/** Classify a thrown error most-specific-first using the SDK's typed exceptions. */
function classifyError(err: unknown): ErrorInfo {
  const e = err as { name?: unknown; message?: unknown; status?: unknown } | null | undefined;
  const status = typeof e?.status === "number" ? e.status : undefined;
  const name = typeof e?.name === "string" ? e.name : "";

  if (err instanceof Anthropic.RateLimitError || status === 429 || name === "RateLimitError") {
    return {
      reply: "I'm rate limited right now — try again in a moment.",
      error: "rate_limited",
      log: false,
    };
  }
  if (
    err instanceof Anthropic.APIConnectionTimeoutError ||
    err instanceof Anthropic.APIConnectionError ||
    name === "APIConnectionTimeoutError" ||
    name === "APIConnectionError"
  ) {
    return {
      reply: "My brain connection failed. Try again.",
      error: "connection_error",
      log: true,
    };
  }
  if (
    status === 402 ||
    name === "PaymentRequiredError" ||
    /insufficient balance|billing_error/i.test(String(e?.message ?? ""))
  ) {
    return {
      reply:
        "My brain is out of credit: the Claude API returned 402 Insufficient Balance. Top up the API account or set ANTHROPIC_API_KEY to a working key, then try again.",
      error: "billing_error",
      log: false,
    };
  }
  if (err instanceof Anthropic.APIError || status !== undefined || name === "APIError") {
    const rawMessage = typeof e?.message === "string" ? e.message.trim() : "";
    const message = rawMessage || (status !== undefined ? `HTTP ${status}` : "unknown error");
    return {
      reply: `My brain call failed: ${message}`,
      error: status !== undefined ? `api_error_${status}` : "api_error",
      log: true,
    };
  }
  return {
    reply: "Something went wrong during my turn.",
    error: "internal_error",
    log: true,
  };
}

/**
 * Run one Claude-backed robot turn.
 * `opts.mcp` and `opts.claudeClient` are test seams; in production they are
 * created here (MCP is imported lazily so unit tests stay independent).
 */
export async function runClaudeTurn(opts: RunTurnOptions): Promise<TurnOutcome> {
  const { world, robotId, budget, config } = opts;

  const usage: TokenUsage = zeroUsage();
  let actionsUsed = 0;
  let mcp: McpSession | null = opts.mcp ?? null;

  const endTurn = (reply: string, error?: string): TurnOutcome => {
    const clean = reply.trim() || "Done.";
    const outcome: TurnOutcome = { reply: clean, actionsUsed, usage };
    if (error !== undefined) outcome.error = error;
    return outcome;
  };

  const onThinking = opts.onThinking
    ? () => {
        try {
          opts.onThinking?.();
        } catch (err) {
          console.error("[runner] onThinking hook failed:", err);
        }
      }
    : undefined;

  try {
    const robot = world.getRobot(robotId);
    if (!robot) {
      return { reply: "Unknown robot.", actionsUsed: 0, usage, error: "unknown robot" };
    }

    const session: McpSession =
      mcp ??
      (opts.mcpFactory ? await opts.mcpFactory(robotId) : await openMcpSession(robotId, world));
    mcp = session;

    // Robots helping a teammate (depth > 0) cannot delegate further.
    const depth = typeof opts.depth === "number" && opts.depth > 0 ? opts.depth : 0;
    const listedTools = await session.listTools();
    const tools = toAnthropicTools(
      depth === 0 ? listedTools : listedTools.filter((t) => t.name !== "ask_robot"),
    );
    const observation = world.observeText(robotId, OBSERVE_DEFAULT_RADIUS);
    const messages: any[] = [
      {
        role: "user",
        content: buildFirstUserMessage({
          robot,
          prompt: opts.prompt,
          budget,
          turnNumber: opts.turnNumber,
          recentEvents: Array.isArray(opts.recentEvents) ? opts.recentEvents : [],
          observation,
          teammates: world
            .getRobots()
            .filter((r) => r.id !== robotId)
            .map((r) => ({ id: r.id, name: r.name })),
        }),
      },
    ];

    const client: any = opts.claudeClient ?? createAnthropicClient();
    const system = buildSystemPrompt(world.size);
    const maxLlmCalls = 2 * budget + 4;
    let llmCalls = 0;
    let used = 0;
    let askCount = 0;
    let teammateActionsUsed = 0;

    const ask = (toolChoice?: "auto" | "none") =>
      callClaude({
        client,
        model: config.model,
        effort: config.effort,
        system,
        tools,
        messages,
        toolChoice,
        onThinking,
        maxTokens: MAX_TOKENS_PER_CALL,
      });

    /**
     * Robot-to-robot messaging: `ask_robot(robot, message)` gives the teammate a
     * short nested turn (its own budget of ASK_ROBOT_BUDGET actions) in the same
     * world and returns its reply as the tool result. The sender pays 1 action;
     * the teammate's actions are added to the turn's action total. Teammates
     * asked for help (depth > 0) cannot ask other robots.
     */
    const runAskRobot = async (rawArgs: Record<string, unknown>): Promise<string> => {
      const parsed = parseToolArgs("ask_robot", rawArgs);
      if (!parsed.ok) return JSON.stringify(makeError("BAD_ARGUMENT", parsed.message));
      const targetArg = String(parsed.args.robot ?? "").trim();
      const message = String(parsed.args.message ?? "").trim();

      if (depth > 0) {
        return JSON.stringify(
          makeError(
            "BAD_ARGUMENT",
            "You were asked for help by a teammate, so you cannot ask other robots right now — do the work yourself.",
          ),
        );
      }

      const teammates = world.getRobots().filter((r) => r.id !== robotId);
      const key = targetArg.toLowerCase();
      const target = teammates.find((r) => r.name.toLowerCase() === key || r.id.toLowerCase() === key);
      if (!target) {
        const names = teammates.map((r) => `${r.name} (${r.id})`).join(", ") || "(none)";
        return JSON.stringify(
          makeError("BAD_ARGUMENT", `No teammate named "${targetArg}". Teammates: ${names}.`),
        );
      }

      if (askCount >= MAX_ASKS_PER_TURN) {
        return JSON.stringify(
          makeError(
            "BLOCKED",
            `You already asked teammates ${MAX_ASKS_PER_TURN} times this turn — finish the remaining work yourself.`,
          ),
        );
      }
      if (teammateActionsUsed >= MAX_TEAMMATE_ACTIONS_PER_TURN) {
        return JSON.stringify(
          makeError(
            "BLOCKED",
            `Your teammates have no helper capacity left this turn (${MAX_TEAMMATE_ACTIONS_PER_TURN} actions used) — finish the remaining work yourself.`,
          ),
        );
      }
      askCount += 1;

      // The ask itself is the sender's action.
      used += 1;
      actionsUsed += 1;
      const senderName = robot?.name ?? robotId;
      safeStep(opts.onStep, {
        tool: "ask_robot",
        args: rawArgs,
        ok: true,
        cost: 1,
        summary: `asked ${target.name}: "${truncate(message, 80)}"`,
        robotId,
        chatLines: [{ robotId, to: target.name, text: message }],
      });
      await abortableSleep(stepPauseMs({ tool: "ask_robot", ok: true }) * paceScaleOf(opts), opts.signal);
      if (opts.signal?.aborted) {
        return JSON.stringify(makeError("BAD_ARGUMENT", "Turn cancelled."));
      }

      const nested = await runClaudeTurn({
        ...opts,
        robotId: target.id,
        prompt: `Your teammate ${senderName} asks: ${message}\n(You are helping a teammate right now: you cannot ask other robots this turn — do the work yourself and end with a short reply to ${senderName}.)`,
        turnId: `${opts.turnId}:ask:${target.id}`,
        budget: ASK_ROBOT_BUDGET,
        depth: depth + 1,
        recentEvents: [],
        mcp: undefined,
        mcpFactory: opts.mcpFactory,
        onStep: (s) => safeStep(opts.onStep, { ...s, robotId: s.robotId ?? target.id }),
      });
      addUsage(usage, nested.usage);
      actionsUsed += nested.actionsUsed;
      teammateActionsUsed += nested.actionsUsed;

      safeStep(opts.onStep, {
        tool: "ask_robot",
        args: rawArgs,
        ok: !nested.error,
        cost: 0,
        summary: `${target.name} replied: "${truncate(nested.reply, 80)}"`,
        robotId: target.id,
        chatLines: [{ robotId: target.id, to: senderName, text: nested.reply }],
      });

      if (nested.error) {
        return JSON.stringify(
          makeError("UNREACHABLE", `${target.name} could not complete the request (${nested.error}): ${nested.reply}`),
        );
      }
      return JSON.stringify(
        makeOk(1, {
          robot: target.name,
          reply: nested.reply,
          actions_used_by_robot: nested.actionsUsed,
          teammate_actions_left: Math.max(0, MAX_TEAMMATE_ACTIONS_PER_TURN - teammateActionsUsed),
        }),
      );
    };

    while (true) {
      if (opts.signal?.aborted) return endTurn("Turn cancelled.");

      llmCalls++;
      const resp = await ask();
      addUsage(usage, resp.usage);

      if (resp.stopReason === "refusal") {
        return endTurn("I couldn't do that.");
      }

      messages.push({ role: "assistant", content: resp.content });

      const calls = resp.content.filter((b: any) => b && b.type === "tool_use");
      if (calls.length === 0 || resp.stopReason !== "tool_use") {
        return endTurn(resp.text || emptyReplyFallback(resp.stopReason, used, budget));
      }

      // Parallel tool calls execute sequentially, in order, each seeing the
      // state left by the previous one; all results go back in ONE user message.
      const results: any[] = [];
      for (const call of calls) {
        const toolName = String(call.name ?? "");
        const args = extractToolArgs(call);
        const toolUseId = String(call.id ?? "");

        if (used >= budget) {
          // Budget spent: reject without touching MCP; costs nothing.
          results.push(toolResultBlock(toolUseId, BUDGET_EXHAUSTED_RESULT));
          continue;
        }

        if (toolName === "ask_robot") {
          // Robot-to-robot: handled here (starts a nested turn for the teammate).
          const text = await runAskRobot(args);
          results.push(toolResultBlock(toolUseId, text));
          continue;
        }

        const r = await session.callTool(toolName, args);
        const text = typeof r?.text === "string" ? r.text : "";
        const s = summarizeToolResult(toolName, args, text);
        if (s.cost > 0) used += s.cost;
        actionsUsed += s.cost;

        const step: StepEvent = {
          tool: toolName,
          args,
          ok: s.ok,
          cost: s.cost,
          summary: s.summary,
        };
        if (s.chat !== undefined) step.chat = s.chat;
        safeStep(opts.onStep, step);

        // Give the player time to watch the action before the next one runs.
        await abortableSleep(stepPauseMs(step) * paceScaleOf(opts), opts.signal);
        if (opts.signal?.aborted) {
          results.push(toolResultBlock(toolUseId, text));
          messages.push({ role: "user", content: results });
          return endTurn("Turn cancelled.");
        }

        results.push(toolResultBlock(toolUseId, text));
      }
      messages.push({ role: "user", content: results });

      if (used >= budget || llmCalls >= maxLlmCalls) {
        if (opts.signal?.aborted) return endTurn("Turn cancelled.");
        // One forced-summary request: tool_choice "none" makes the model answer in text.
        messages.push({ role: "user", content: SUMMARY_PROMPT });
        const final = await ask("none");
        addUsage(usage, final.usage);
        return endTurn(final.text || `I used ${used} of ${budget} actions this turn.`);
      }
    }
  } catch (err) {
    const info = classifyError(err);
    if (info.log) console.error("[runner] turn failed:", err);
    return endTurn(info.reply, info.error);
  } finally {
    if (mcp) {
      try {
        await mcp.close();
      } catch (err) {
        console.warn("[runner] failed to close MCP session:", err);
      }
    }
  }
}

function normalizeOutcome(o: Partial<TurnOutcome> | null | undefined): TurnOutcome {
  const u = o?.usage;
  const outcome: TurnOutcome = {
    reply: typeof o?.reply === "string" && o.reply.trim() ? o.reply.trim() : "Done.",
    actionsUsed:
      typeof o?.actionsUsed === "number" && Number.isFinite(o.actionsUsed) ? o.actionsUsed : 0,
    usage: {
      inputTokens: typeof u?.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : 0,
      outputTokens: typeof u?.outputTokens === "number" && Number.isFinite(u.outputTokens) ? u.outputTokens : 0,
      cacheReadTokens:
        typeof u?.cacheReadTokens === "number" && Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : 0,
    },
  };
  if (typeof o?.error === "string" && o.error) outcome.error = o.error;
  return outcome;
}

/** Run a turn with the deterministic scripted brain (demo/tests, no LLM). Loaded lazily. */
export async function runFakeTurnDispatch(opts: RunTurnOptions): Promise<TurnOutcome> {
  try {
    const mod = await import("../fake/scriptedBrain.ts");
    const pace = paceScaleOf(opts);
    const outcome = await mod.runFakeTurn({
      world: opts.world,
      robotId: opts.robotId,
      prompt: opts.prompt,
      budget: opts.budget,
      onStep: opts.onStep,
      signal: opts.signal,
      pause: (step) => abortableSleep(stepPauseMs(step) * pace, opts.signal),
    });
    return normalizeOutcome(outcome);
  } catch (err) {
    console.error("[runner] fake brain failed:", err);
    return {
      reply: "Something went wrong during my turn.",
      actionsUsed: 0,
      usage: zeroUsage(),
      error: "fake_brain_error",
    };
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const e = err as { name?: unknown } | null | undefined;
  return e?.name === "AbortError";
}

/**
 * Cache of `baseUrl|model` keys known not to support Ollama's native `tools`
 * API (HTTP 400 "does not support tools"), so subsequent turns skip the probe
 * and go straight to prompt-mode `<tool_call>` execution.
 */
const promptModeModelCache = new Set<string>();

/** Clear the cached prompt-mode model set (used by unit tests). */
export function clearPromptModeModelCache(): void {
  promptModeModelCache.clear();
}

function classifyLocalError(err: unknown, baseUrl: string, model: string): ErrorInfo {
  if (err instanceof LocalModelsConnectionError) {
    return {
      reply: `Could not reach the local-models server at ${err.baseUrl || baseUrl}. Start Ollama, vLLM, or llama-server (or run with BRAIN=fake) and try again.`,
      error: "connection_error",
      log: true,
    };
  }
  if (err instanceof LocalModelsApiError) {
    if (err.status === 429) {
      return {
        reply: "I'm rate limited right now — try again in a moment.",
        error: "rate_limited",
        log: false,
      };
    }
    if (err.status === 404 || /model\s+['"]?.+['"]?\s+not\s+found/i.test(err.message)) {
      return {
        reply: `Local model "${model}" was not found at ${baseUrl}. Pick or pull it in the top-right model menu (or run \`ollama pull ${model}\` / set LOCAL_MODELS_MODEL) and try again.`,
        error: "model_not_found",
        log: true,
      };
    }
    return {
      reply: `My local-models brain call failed (${model}): ${err.message}`,
      error: `api_error_${err.status}`,
      log: true,
    };
  }
  return {
    reply: "Something went wrong during my turn.",
    error: "internal_error",
    log: true,
  };
}

function stableCallKey(toolName: string, args: Record<string, unknown>): string {
  const entries = Object.keys(args)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(args[k])}`);
  return `${toolName}:{${entries.join(",")}}`;
}

function appendRepeatHint(rawToolResult: string): string {
  const hint =
    "You repeated the exact same failed call. Do not retry it unchanged: change coordinates or tool, call observe(4) to re-check surroundings, or stop and explain why.";
  try {
    const parsed = JSON.parse(rawToolResult);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.error && typeof parsed.error === "object") {
      return JSON.stringify({
        ...parsed,
        error: {
          ...parsed.error,
          hint,
        },
      });
    }
  } catch {
    /* fall through */
  }
  return `${rawToolResult}\nNOTE: ${hint}`;
}

const MAX_TOKENS_RECOVERY_PROMPT =
  "Your reasoning hit the token limit before producing a tool call or final answer. Respond concisely now: either invoke the next tool directly or give a 1-2 sentence summary.";

const MAX_CONSECUTIVE_ZERO_PROGRESS_CALLS = 10;

function enrichLocalToolResult(
  toolName: string,
  text: string,
  robot: { x: number; y: number; z: number; inventory: Record<string, number> } | undefined,
): string {
  if (!robot) return text;
  if (toolName === "observe") {
    const hints = extractNearbyResourceHints(text, robot);
    if (hints.length > 0 && !text.includes("VISIBLE TARGETS:")) {
      return `${text}\nVISIBLE TARGETS: ${hints.join(" | ")}`;
    }
    return text;
  }
  if (toolName === "inventory") {
    const craftable = computeCraftableHints(robot.inventory ?? {});
    if (craftable.length === 0) return text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && parsed.ok === true && parsed.data && typeof parsed.data === "object") {
        return JSON.stringify({
          ...parsed,
          data: {
            ...parsed.data,
            craftable_now: craftable,
          },
        });
      }
    } catch {
      /* ignore non-JSON */
    }
  }
  return text;
}

/**
 * Run one local open-weight robot turn over Ollama (or any OpenAI-compatible
 * `/chat/completions` endpoint: vLLM, llama-server, LM Studio), using the
 * compact skillset and tactical context from `skillset.ts`.
 *
 * Works with ANY open-source model retrievable through Ollama:
 * - Uses native OpenAI `tools` when supported by the model.
 * - Automatically falls back to `<tool_call>` prompt-mode when Ollama reports
 *   that a model does not support native `tools` (e.g. gemma2, llama3, deepseek-r1).
 */
export async function runLocalModelTurn(opts: RunTurnOptions): Promise<TurnOutcome> {
  const { world, robotId, budget, config } = opts;
  const srcCfg = config.localModels;
  const localCfg = {
    baseUrl: srcCfg?.baseUrl || DEFAULT_LOCAL_MODELS_BASE_URL,
    model: srcCfg?.model || config.model || DEFAULT_LOCAL_MODELS_MODEL,
    apiKey: srcCfg?.apiKey || "",
    temperature: srcCfg?.temperature ?? DEFAULT_LOCAL_MODELS_TEMPERATURE,
    maxTokens: srcCfg?.maxTokens ?? DEFAULT_LOCAL_MODELS_MAX_TOKENS,
    timeoutMs: srcCfg?.timeoutMs,
    numCtx: srcCfg?.numCtx,
    reasoningEffort: srcCfg?.reasoningEffort,
  };

  const usage: TokenUsage = zeroUsage();
  let actionsUsed = 0;
  let mcp: McpSession | null = opts.mcp ?? null;

  const endTurn = (reply: string, error?: string): TurnOutcome => {
    const clean = reply.trim() || "Done.";
    const outcome: TurnOutcome = { reply: clean, actionsUsed, usage };
    if (error !== undefined) outcome.error = error;
    return outcome;
  };

  const onThinking = opts.onThinking
    ? () => {
        try {
          opts.onThinking?.();
        } catch (err) {
          console.error("[runner] onThinking hook failed:", err);
        }
      }
    : undefined;

  try {
    const robot = world.getRobot(robotId);
    if (!robot) {
      return { reply: "Unknown robot.", actionsUsed: 0, usage, error: "unknown robot" };
    }

    const session: McpSession =
      mcp ??
      (opts.mcpFactory ? await opts.mcpFactory(robotId) : await openMcpSession(robotId, world));
    mcp = session;

    const depth = typeof opts.depth === "number" && opts.depth > 0 ? opts.depth : 0;
    const listedTools = await session.listTools();
    const tools = toOpenAiTools(
      depth === 0 ? listedTools : listedTools.filter((t) => t.name !== "ask_robot"),
    );
    const observation = world.observeText(robotId, OBSERVE_DEFAULT_RADIUS);
    const baseSystemPrompt = buildLocalSystemPrompt(world.size);
    const cacheKey = `${localCfg.baseUrl}|${localCfg.model}`;
    const hasInjectedClient = Boolean(opts.localModelsClient);
    let promptMode = !hasInjectedClient && promptModeModelCache.has(cacheKey);
    const systemMessage: OpenAiMessage = {
      role: "system",
      content: promptMode ? baseSystemPrompt + buildPromptModeToolsAddendum(tools) : baseSystemPrompt,
    };

    const messages: OpenAiMessage[] = [
      systemMessage,
      {
        role: "user",
        content: buildLocalFirstUserMessage({
          robot,
          prompt: opts.prompt,
          budget,
          turnNumber: opts.turnNumber,
          recentEvents: Array.isArray(opts.recentEvents) ? opts.recentEvents : [],
          observation,
          teammates: world
            .getRobots()
            .filter((r) => r.id !== robotId)
            .map((r) => ({ id: r.id, name: r.name })),
        }),
      },
    ];

    const client: LocalModelsClient =
      (opts.localModelsClient as LocalModelsClient | undefined) ??
      createLocalModelsClient({
        baseUrl: localCfg.baseUrl,
        apiKey: localCfg.apiKey,
        timeoutMs: localCfg.timeoutMs,
      });

    const maxLlmCalls = 2 * budget + 4;
    let llmCalls = 0;
    let used = 0;
    let askCount = 0;
    let teammateActionsUsed = 0;
    let maxTokensRecoveries = 0;
    let consecutiveZeroProgressCalls = 0;
    const failCountsByKey = new Map<string, number>();

    const ask = async (toolChoice?: "auto" | "none") => {
      try {
        return await callLocalModel({
          client,
          model: localCfg.model,
          messages,
          tools,
          toolChoice,
          promptModeTools: promptMode,
          temperature: localCfg.temperature,
          maxTokens: localCfg.maxTokens,
          numCtx: localCfg.numCtx,
          reasoningEffort: localCfg.reasoningEffort,
          signal: opts.signal,
          onThinking,
        });
      } catch (err) {
        if (!promptMode && toolChoice !== "none" && isToolsUnsupportedError(err)) {
          promptMode = true;
          if (!hasInjectedClient) promptModeModelCache.add(cacheKey);
          systemMessage.content = baseSystemPrompt + buildPromptModeToolsAddendum(tools);
          console.log(
            `[local-models] Model "${localCfg.model}" does not support native tools API — switched to <tool_call> prompt mode.`,
          );
          return await callLocalModel({
            client,
            model: localCfg.model,
            messages,
            tools,
            toolChoice,
            promptModeTools: true,
            temperature: localCfg.temperature,
            maxTokens: localCfg.maxTokens,
            numCtx: localCfg.numCtx,
            reasoningEffort: localCfg.reasoningEffort,
            signal: opts.signal,
            onThinking,
          });
        }
        throw err;
      }
    };

    const runAskRobot = async (rawArgs: Record<string, unknown>): Promise<string> => {
      const parsed = parseToolArgs("ask_robot", rawArgs);
      if (!parsed.ok) return JSON.stringify(makeError("BAD_ARGUMENT", parsed.message));
      const targetArg = String(parsed.args.robot ?? "").trim();
      const message = String(parsed.args.message ?? "").trim();

      if (depth > 0) {
        return JSON.stringify(
          makeError(
            "BAD_ARGUMENT",
            "You were asked for help by a teammate, so you cannot ask other robots right now — do the work yourself.",
          ),
        );
      }

      const teammates = world.getRobots().filter((r) => r.id !== robotId);
      const key = targetArg.toLowerCase();
      const target = teammates.find((r) => r.name.toLowerCase() === key || r.id.toLowerCase() === key);
      if (!target) {
        const names = teammates.map((r) => `${r.name} (${r.id})`).join(", ") || "(none)";
        return JSON.stringify(
          makeError("BAD_ARGUMENT", `No teammate named "${targetArg}". Teammates: ${names}.`),
        );
      }

      if (askCount >= MAX_ASKS_PER_TURN) {
        return JSON.stringify(
          makeError(
            "BLOCKED",
            `You already asked teammates ${MAX_ASKS_PER_TURN} times this turn — finish the remaining work yourself.`,
          ),
        );
      }
      if (teammateActionsUsed >= MAX_TEAMMATE_ACTIONS_PER_TURN) {
        return JSON.stringify(
          makeError(
            "BLOCKED",
            `Your teammates have no helper capacity left this turn (${MAX_TEAMMATE_ACTIONS_PER_TURN} actions used) — finish the remaining work yourself.`,
          ),
        );
      }
      askCount += 1;

      used += 1;
      actionsUsed += 1;
      const senderName = robot?.name ?? robotId;
      safeStep(opts.onStep, {
        tool: "ask_robot",
        args: rawArgs,
        ok: true,
        cost: 1,
        summary: `asked ${target.name}: "${truncate(message, 80)}"`,
        robotId,
        chatLines: [{ robotId, to: target.name, text: message }],
      });
      await abortableSleep(stepPauseMs({ tool: "ask_robot", ok: true }) * paceScaleOf(opts), opts.signal);
      if (opts.signal?.aborted) {
        return JSON.stringify(makeError("BAD_ARGUMENT", "Turn cancelled."));
      }

      const nested = await runLocalModelTurn({
        ...opts,
        robotId: target.id,
        prompt: `Your teammate ${senderName} asks: ${message}\n(You are helping a teammate right now: you cannot ask other robots this turn — do the work yourself and end with a short reply to ${senderName}.)`,
        turnId: `${opts.turnId}:ask:${target.id}`,
        budget: ASK_ROBOT_BUDGET,
        depth: depth + 1,
        recentEvents: [],
        mcp: undefined,
        mcpFactory: opts.mcpFactory,
        onStep: (s) => safeStep(opts.onStep, { ...s, robotId: s.robotId ?? target.id }),
      });
      addUsage(usage, nested.usage);
      actionsUsed += nested.actionsUsed;
      teammateActionsUsed += nested.actionsUsed;

      safeStep(opts.onStep, {
        tool: "ask_robot",
        args: rawArgs,
        ok: !nested.error,
        cost: 0,
        summary: `${target.name} replied: "${truncate(nested.reply, 80)}"`,
        robotId: target.id,
        chatLines: [{ robotId: target.id, to: senderName, text: nested.reply }],
      });

      if (nested.error) {
        return JSON.stringify(
          makeError("UNREACHABLE", `${target.name} could not complete the request (${nested.error}): ${nested.reply}`),
        );
      }
      return JSON.stringify(
        makeOk(1, {
          robot: target.name,
          reply: nested.reply,
          actions_used_by_robot: nested.actionsUsed,
          teammate_actions_left: Math.max(0, MAX_TEAMMATE_ACTIONS_PER_TURN - teammateActionsUsed),
        }),
      );
    };

    while (true) {
      if (opts.signal?.aborted) return endTurn("Turn cancelled.");

      llmCalls++;
      const resp = await ask();
      addUsage(usage, resp.usage);

      messages.push(resp.assistantMessage);

      if (resp.toolCalls.length === 0) {
        // One-shot recovery if a thinking model ran out of output room before emitting a tool call or reply.
        if (
          resp.stopReason === "max_tokens" &&
          !resp.text &&
          maxTokensRecoveries < 1 &&
          llmCalls < maxLlmCalls
        ) {
          maxTokensRecoveries += 1;
          messages.push({ role: "user", content: MAX_TOKENS_RECOVERY_PROMPT });
          continue;
        }
        return endTurn(resp.text || emptyReplyFallback(resp.stopReason, used, budget));
      }

      const usedBeforeStep = used;
      const promptModeResults: string[] = [];

      const recordToolResult = (toolCallId: string, toolName: string, content: string): void => {
        if (promptMode) {
          promptModeResults.push(`TOOL RESULT [${toolName}]: ${content}`);
        } else {
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: toolName,
            content,
          });
        }
      };

      for (const tc of resp.toolCalls) {
        if (used >= budget) {
          recordToolResult(tc.id, tc.name, BUDGET_EXHAUSTED_RESULT);
          continue;
        }

        if (tc.parseError) {
          const errText = JSON.stringify(makeError("BAD_ARGUMENT", tc.parseError));
          safeStep(opts.onStep, {
            tool: tc.name,
            args: {},
            ok: false,
            cost: 0,
            summary: `failed: BAD_ARGUMENT - ${tc.parseError}`,
          });
          recordToolResult(tc.id, tc.name, errText);
          continue;
        }

        if (tc.name === "ask_robot") {
          const text = await runAskRobot(tc.args);
          recordToolResult(tc.id, tc.name, text);
          continue;
        }

        const r = await session.callTool(tc.name, tc.args);
        let text = typeof r?.text === "string" ? r.text : "";
        const s = summarizeToolResult(tc.name, tc.args, text);
        if (s.cost > 0) used += s.cost;
        actionsUsed += s.cost;

        if (!s.ok) {
          const failKey = stableCallKey(tc.name, tc.args);
          const count = (failCountsByKey.get(failKey) ?? 0) + 1;
          failCountsByKey.set(failKey, count);
          if (count >= 2) {
            text = appendRepeatHint(text);
          }
        } else {
          text = enrichLocalToolResult(tc.name, text, world.getRobot(robotId) ?? robot);
        }

        const step: StepEvent = {
          tool: tc.name,
          args: tc.args,
          ok: s.ok,
          cost: s.cost,
          summary: s.summary,
        };
        if (s.chat !== undefined) step.chat = s.chat;
        safeStep(opts.onStep, step);

        await abortableSleep(stepPauseMs(step) * paceScaleOf(opts), opts.signal);
        recordToolResult(tc.id, tc.name, text);
        if (opts.signal?.aborted) {
          if (promptMode && promptModeResults.length > 0) {
            messages.push({ role: "user", content: promptModeResults.join("\n") });
          }
          return endTurn("Turn cancelled.");
        }
      }

      if (used > usedBeforeStep) {
        consecutiveZeroProgressCalls = 0;
      } else {
        consecutiveZeroProgressCalls += 1;
      }

      const mustStop =
        used >= budget ||
        llmCalls >= maxLlmCalls ||
        consecutiveZeroProgressCalls >= MAX_CONSECUTIVE_ZERO_PROGRESS_CALLS;

      if (mustStop) {
        if (opts.signal?.aborted) return endTurn("Turn cancelled.");
        const stopReasonPrompt =
          used >= budget
            ? SUMMARY_PROMPT
            : "You have made several consecutive calls without progress. Stop calling tools and explain briefly what you did or what blocked you in one or two sentences.";
        if (promptMode) {
          // Keep strict user/assistant alternation by folding the summary prompt into the tool-results user turn.
          const combined =
            promptModeResults.length > 0
              ? `${promptModeResults.join("\n")}\n\n${stopReasonPrompt}`
              : stopReasonPrompt;
          messages.push({ role: "user", content: combined });
        } else {
          messages.push({ role: "user", content: stopReasonPrompt });
        }
        const final = await ask("none");
        addUsage(usage, final.usage);
        return endTurn(final.text || `I used ${used} of ${budget} actions this turn.`);
      }

      if (promptMode && promptModeResults.length > 0) {
        messages.push({ role: "user", content: promptModeResults.join("\n") });
      }
    }
  } catch (err) {
    if (isAbortError(err, opts.signal)) {
      return endTurn("Turn cancelled.");
    }
    const info = classifyLocalError(err, localCfg.baseUrl, localCfg.model);
    if (info.log) console.error("[runner] local turn failed:", err);
    return endTurn(info.reply, info.error);
  } finally {
    if (mcp) {
      try {
        await mcp.close();
      } catch (err) {
        console.warn("[runner] failed to close MCP session:", err);
      }
    }
  }
}

export const runTurn: RunTurnFn = (opts) => {
  if (opts.brain === "fake") return runFakeTurnDispatch(opts);
  if (opts.brain === "local-models") return runLocalModelTurn(opts);
  return runClaudeTurn(opts);
};
