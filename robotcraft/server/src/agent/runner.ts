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
import { buildFirstUserMessage, buildSystemPrompt } from "./prompt.ts";
import { summarizeToolResult, toAnthropicTools, toolResultBlock } from "./tools.ts";
import { asTraceBus } from "./tracer.ts";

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
  const tracer = asTraceBus(opts.tracer);
  const traceTurnId = opts.rootTurnId ?? opts.turnId;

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
        rootTurnId: traceTurnId,
        tracer: opts.tracer,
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
      const roundStart = Date.now();
      const resp = await ask();
      const roundMs = Math.max(0, Date.now() - roundStart);
      addUsage(usage, resp.usage);

      const calls = resp.content.filter((b: any) => b && b.type === "tool_use");

      if (tracer) {
        tracer.emit(traceTurnId, "llm_round", {
          round: llmCalls,
          robotId: robot.id,
          robotName: robot.name,
          robotColor: robot.color,
          depth,
          durationMs: roundMs,
          stopReason: resp.stopReason,
          thinking: resp.thinking ?? "",
          text: resp.text,
          toolCalls: calls.map((c: any) => ({
            id: String(c.id ?? ""),
            name: String(c.name ?? ""),
            args: extractToolArgs(c),
          })),
          usage: resp.usage,
        });
      }

      if (resp.stopReason === "refusal") {
        return endTurn("I couldn't do that.");
      }

      messages.push({ role: "assistant", content: resp.content });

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
        if (tracer && toolName === "observe") {
          tracer.emit(traceTurnId, "observation", {
            round: llmCalls,
            robotId: robot.id,
            robotName: robot.name,
            robotColor: robot.color,
            depth,
            radius: args.radius ?? OBSERVE_DEFAULT_RADIUS,
            output: text,
          });
        }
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
        const finalStart = Date.now();
        const final = await ask("none");
        const finalMs = Math.max(0, Date.now() - finalStart);
        addUsage(usage, final.usage);
        if (tracer) {
          tracer.emit(traceTurnId, "llm_round", {
            round: llmCalls + 1,
            robotId: robot.id,
            robotName: robot.name,
            robotColor: robot.color,
            depth,
            forcedSummary: true,
            durationMs: finalMs,
            stopReason: final.stopReason,
            thinking: final.thinking ?? "",
            text: final.text,
            toolCalls: [],
            usage: final.usage,
          });
        }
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

export const runTurn: RunTurnFn = (opts) =>
  opts.brain === "fake" ? runFakeTurnDispatch(opts) : runClaudeTurn(opts);
