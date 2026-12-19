/**
 * Tests for the Claude agent loop (runner.ts), plus the prompt builder and
 * tool-result summarizer. Uses injected MCP + Claude client test seams, so no
 * network, no API key, and no world/mcp/fake modules are required.
 */
import { describe, expect, it, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import {
  ACTIONS_PER_TURN,
  AIR,
  BLOCKS,
  RECIPES,
  TOOL_DEFS,
  describeRecipe,
} from "shared";
import type { PlayerInfo, RobotInfo } from "shared";
import type {
  Config,
  IWorldSim,
  McpSession,
  McpToolInfo,
  RunTurnOptions,
  StepEvent,
  TokenUsage,
} from "../src/contracts.ts";
import { runClaudeTurn, runTurn } from "../src/agent/runner.ts";
import { buildFirstUserMessage, buildSystemPrompt } from "../src/agent/prompt.ts";
import { summarizeToolResult, toAnthropicTools } from "../src/agent/tools.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OBSERVE_TEXT = [
  "SELF robot_1 @ (66, 9, 61) facing west(-x) | tool_tier: 1 (wood_pickaxe)",
  "SURFACE (topmost block per column, block@y), radius 2:",
  "          x=65   x=66   x=67",
  "  z=60     G@9    V@12   G@9",
  "  z=61     G@9     @9    G@9",
  "LEGEND: G=grass V=leaves",
].join("\n");

const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 8787,
    model: "claude-opus-5-5",
    effort: "medium",
    actionsPerTurn: ACTIONS_PER_TURN,
    moveMaxSteps: 8,
    maxRobots: 3,
    dailyTurnCap: 200,
    brain: "claude",
    dbPath: ":memory:",
    seed: 1337,
    saveIntervalMs: 5000,
    ...overrides,
  };
}

function makeRobot(overrides: Partial<RobotInfo> = {}): RobotInfo {
  return {
    id: "robot_1",
    name: "Rusty",
    color: "#ff8c42",
    x: 66,
    y: 9,
    z: 61,
    facing: "west",
    inventory: { wood_pickaxe: 1, planks: 4 },
    ...overrides,
  };
}

/** Minimal IWorldSim stub: the runner only calls getRobot()/getRobots(), observeText(), and (via MCP) nothing else. */
function makeWorld(
  opts: { robot?: RobotInfo | null; robots?: RobotInfo[]; observeText?: string } = {},
): IWorldSim {
  const robots: RobotInfo[] =
    opts.robots ?? (opts.robot === undefined ? [makeRobot()] : opts.robot ? [opts.robot] : []);
  const player: PlayerInfo = {
    name: "Alex",
    x: 64,
    y: 9,
    z: 60,
    yaw: 0,
    pitch: 0,
    inventory: { dirt: 16 },
  };
  return {
    rev: 7,
    size: { x: 128, y: 48, z: 128 },
    getBlock: () => 0,
    getRobot: (id: string) => robots.find((r) => r.id === id),
    getRobots: () => robots,
    getPlayer: () => player,
    apply: () => {
      throw new Error("world.apply must not be called by the runner");
    },
    observeText: () => opts.observeText ?? OBSERVE_TEXT,
    drainDeltas: () => [],
    updatePlayerState: () => true,
    serialize: () => ({
      seed: 1337,
      size: { x: 128, y: 48, z: 128 },
      rev: 7,
      blocks: new Uint8Array(0),
      robots,
      player,
    }),
  };
}

type ToolHandler = (name: string, args: Record<string, unknown>) => string | Promise<string>;

/** Simulated MCP tool results matching the design doc's result shapes. */
function defaultToolText(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "observe":
      return OBSERVE_TEXT;
    case "inventory":
      return JSON.stringify({
        ok: true,
        cost: 0,
        data: { items: { wood_pickaxe: 1, planks: 4 }, tool_tier: 1, pos: [66, 9, 61], facing: "west" },
      });
    case "move_to":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { path: [[66, 9, 61], [66, 9, 60]], moved_to: [66, 9, 60], arrived: true, steps_left: 0 },
      });
    case "mine":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { block: "log", dropped: [{ item: "log", count: 1 }], inventory_delta: { log: 1 } },
      });
    case "place":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { placed: args, inventory_delta: { [String(args.block)]: -1 } },
      });
    case "craft":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { recipe: args.recipe, count: args.count, inventory_delta: {} },
      });
    case "say":
      return JSON.stringify({ ok: true, cost: 1, data: { sent: true } });
    default:
      return JSON.stringify({
        ok: false,
        cost: 0,
        error: { code: "BAD_ARGUMENT", message: `Unknown tool ${name}` },
      });
  }
}

interface StubMcp extends McpSession {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  listToolsCalls: number;
  closeCalls: number;
}

function makeMcp(handler?: ToolHandler): StubMcp {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tools: McpToolInfo[] = TOOL_DEFS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.jsonSchema,
  }));
  const mcp: StubMcp = {
    calls,
    listToolsCalls: 0,
    closeCalls: 0,
    async listTools() {
      mcp.listToolsCalls++;
      return tools;
    },
    async callTool(name, args) {
      calls.push({ name, args: { ...args } });
      const text = handler ? await handler(name, args) : defaultToolText(name, args);
      return { text };
    },
    async close() {
      mcp.closeCalls++;
    },
  };
  return mcp;
}

interface MockUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
}

interface MockMessage {
  content: any[];
  stop_reason: string;
  usage?: MockUsage;
}

type MockStep = MockMessage | ((params: any) => MockMessage | Promise<MockMessage>);
type MockResponses = MockStep[] | ((params: any, index: number) => MockMessage | Promise<MockMessage>);

/**
 * Mock of `{ beta: { messages: { stream } } }`: claude.ts only uses
 * `stream.finalMessage()` (and optionally `.on`). Each call returns the next
 * scripted response; requests are deep-cloned at call time for assertions.
 */
function makeClaude(responses: MockResponses) {
  const requests: any[] = [];
  let index = 0;
  const stream = (params: any) => {
    const snapshot = JSON.parse(JSON.stringify(params));
    requests.push(snapshot);
    const i = index++;
    const resolve = async (): Promise<MockMessage> => {
      if (typeof responses === "function") return responses(snapshot, i);
      if (i >= responses.length) throw new Error(`unexpected Claude call #${i + 1}`);
      const step = responses[i];
      return typeof step === "function" ? step(snapshot) : step;
    };
    return {
      on: () => {},
      finalMessage: async () => resolve(),
    };
  };
  const client = { beta: { messages: { stream } } };
  return { client, requests };
}

function failingClient(err: unknown) {
  return {
    beta: {
      messages: {
        stream: () => ({
          on: () => {},
          finalMessage: async () => {
            throw err;
          },
        }),
      },
    },
  };
}

function textBlock(text: string) {
  return { type: "text", text };
}

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return { type: "tool_use", id, name, input };
}

function msg(content: any[], stop_reason: string, usage: MockUsage = {}): MockMessage {
  return { content, stop_reason, usage };
}

function makeOpts(overrides: Partial<RunTurnOptions> = {}): RunTurnOptions {
  return {
    world: makeWorld(),
    robotId: "robot_1",
    prompt: "Chop the nearest tree and craft planks.",
    turnId: "turn_test_0",
    budget: 10,
    brain: "claude",
    recentEvents: ["player placed planks at (64,9,59)"],
    turnNumber: 4,
    config: makeConfig(),
    paceScale: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// runClaudeTurn
// ---------------------------------------------------------------------------

describe("runClaudeTurn", () => {
  it("normal finish: no tool_use -> reply is the text, 0 actions, usage recorded", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([
      msg([textBlock("Nothing to do: the tree is already gone.")], "end_turn", {
        input_tokens: 120,
        output_tokens: 15,
        cache_read_input_tokens: 40,
      }),
    ]);
    const onStep = vi.fn();
    const onThinking = vi.fn();

    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client, onStep, onThinking }));

    expect(outcome.reply).toBe("Nothing to do: the tree is already gone.");
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.usage).toEqual({ inputTokens: 120, outputTokens: 15, cacheReadTokens: 40 });
    expect(outcome.error).toBeUndefined();
    expect(onStep).not.toHaveBeenCalled();
    expect(onThinking).toHaveBeenCalledTimes(1);
    expect(mcp.listToolsCalls).toBe(1);
    expect(mcp.calls).toHaveLength(0);
    expect(mcp.closeCalls).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("tool_use then final text: executes via MCP, appends tool_result, sums usage across calls", async () => {
    const mcp = makeMcp();
    const firstContent = [
      textBlock("Walking to the tree."),
      toolUse("toolu_1", "move_to", { x: 66, z: 60 }),
    ];
    const { client, requests } = makeClaude([
      msg(firstContent, "tool_use", { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0 }),
      msg([textBlock("I walked to the tree.")], "end_turn", {
        input_tokens: 140,
        output_tokens: 12,
        cache_read_input_tokens: 80,
      }),
    ]);
    const steps: StepEvent[] = [];

    const outcome = await runClaudeTurn(
      makeOpts({ mcp, claudeClient: client, onStep: (s) => steps.push(s) }),
    );

    expect(outcome.reply).toBe("I walked to the tree.");
    expect(outcome.actionsUsed).toBe(1);
    expect(outcome.error).toBeUndefined();
    expect(outcome.usage).toEqual({ inputTokens: 240, outputTokens: 42, cacheReadTokens: 80 });

    expect(mcp.calls).toEqual([{ name: "move_to", args: { x: 66, z: 60 } }]);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      tool: "move_to",
      args: { x: 66, z: 60 },
      ok: true,
      cost: 1,
      summary: "moved to (66,9,60), arrived",
    });
    expect(steps[0].chat).toBeUndefined();

    expect(requests).toHaveLength(2);
    // Assistant turn is echoed back verbatim...
    expect(requests[1].messages[1]).toEqual({ role: "assistant", content: firstContent });
    // ...followed by ONE user message carrying the tool_result block.
    expect(requests[1].messages).toHaveLength(3);
    expect(requests[1].messages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: defaultToolText("move_to", { x: 66, z: 60 }),
        },
      ],
    });
    expect(requests[1].tool_choice).toEqual({ type: "auto" });
    expect(mcp.closeCalls).toBe(1);
  });

  it("budget exhaustion: actions past budget get BUDGET_EXHAUSTED without calling MCP, then one forced-summary call", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([
      msg(
        [
          toolUse("toolu_a", "mine", { x: 66, y: 8, z: 60 }),
          toolUse("toolu_b", "say", { text: "Chopping!" }),
          toolUse("toolu_c", "move_to", { x: 66, z: 61 }),
        ],
        "tool_use",
        { input_tokens: 100, output_tokens: 30 },
      ),
      msg([textBlock("I mined one log and greeted the player; the walk remains.")], "end_turn", {
        input_tokens: 150,
        output_tokens: 20,
        cache_read_input_tokens: 90,
      }),
    ]);
    const steps: StepEvent[] = [];

    const outcome = await runClaudeTurn(
      makeOpts({ mcp, claudeClient: client, budget: 2, onStep: (s) => steps.push(s) }),
    );

    // Reply comes from the forced-summary call.
    expect(outcome.reply).toBe("I mined one log and greeted the player; the walk remains.");
    expect(outcome.actionsUsed).toBe(2);
    expect(outcome.usage).toEqual({ inputTokens: 250, outputTokens: 50, cacheReadTokens: 90 });

    // Only the first two cost-1 actions reached MCP; the third never did.
    expect(mcp.calls.map((c) => c.name)).toEqual(["mine", "say"]);
    expect(steps.map((s) => s.summary)).toEqual([
      "mined log at (66,8,60)",
      'said: "Chopping!"',
    ]);
    expect(steps[1].chat).toBe("Chopping!");

    // Second request is the forced summary: tool_choice none + summary instruction.
    expect(requests).toHaveLength(2);
    expect(requests[1].tool_choice).toEqual({ type: "none" });
    const resultsMsg = requests[1].messages[2];
    expect(resultsMsg.role).toBe("user");
    expect(resultsMsg.content.map((b: any) => b.tool_use_id)).toEqual([
      "toolu_a",
      "toolu_b",
      "toolu_c",
    ]);
    expect(JSON.parse(resultsMsg.content[2].content)).toEqual({
      ok: false,
      cost: 0,
      error: {
        code: "BUDGET_EXHAUSTED",
        message: "Action budget exhausted; no more actions this turn.",
      },
    });
    const lastMessage = requests[1].messages[requests[1].messages.length - 1];
    expect(lastMessage).toEqual({
      role: "user",
      content: "Action budget reached. Summarize what you accomplished and what remains in one or two sentences.",
    });
    expect(mcp.closeCalls).toBe(1);
  });

  it("parallel tool calls in one assistant message execute sequentially and return in ONE user message", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([
      msg(
        [
          toolUse("t1", "observe", { radius: 2 }),
          toolUse("t2", "mine", { x: 66, y: 8, z: 61 }),
          toolUse("t3", "inventory", {}),
        ],
        "tool_use",
        { input_tokens: 100, output_tokens: 25 },
      ),
      msg([textBlock("Observed the area and mined a log.")], "end_turn", {
        input_tokens: 130,
        output_tokens: 9,
        cache_read_input_tokens: 90,
      }),
    ]);
    const steps: StepEvent[] = [];

    const outcome = await runClaudeTurn(
      makeOpts({ mcp, claudeClient: client, onStep: (s) => steps.push(s) }),
    );

    expect(outcome.reply).toBe("Observed the area and mined a log.");
    expect(outcome.actionsUsed).toBe(1); // observe 0 + mine 1 + inventory 0

    // Sequential execution in order.
    expect(mcp.calls.map((c) => c.name)).toEqual(["observe", "mine", "inventory"]);
    expect(mcp.calls[0].args).toEqual({ radius: 2 });
    expect(mcp.calls[1].args).toEqual({ x: 66, y: 8, z: 61 });
    expect(mcp.calls[2].args).toEqual({});

    expect(steps.map((s) => s.summary)).toEqual([
      "observed surroundings",
      "mined log at (66,8,61)",
      "checked inventory",
    ]);
    expect(steps.map((s) => s.cost)).toEqual([0, 1, 0]);
    expect(steps.map((s) => s.ok)).toEqual([true, true, true]);

    // All three tool_results arrive together in a single user message.
    const userMessages = requests[1].messages.filter((m: any) => m.role === "user");
    expect(userMessages).toHaveLength(2); // initial task + one tool-results message
    const results = userMessages[1].content;
    expect(Array.isArray(results)).toBe(true);
    expect(results).toHaveLength(3);
    expect(results.map((r: any) => r.type)).toEqual(["tool_result", "tool_result", "tool_result"]);
    expect(results.map((r: any) => r.tool_use_id)).toEqual(["t1", "t2", "t3"]);
    expect(results[0].content).toBe(OBSERVE_TEXT);
    expect(results[2].content).toBe(defaultToolText("inventory", {}));
  });

  it("refusal stop_reason -> 'I couldn't do that.' and no tool execution", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([
      msg(
        [textBlock("I can't help with that."), toolUse("toolu_r", "mine", { x: 1, y: 2, z: 3 })],
        "refusal",
        { input_tokens: 50, output_tokens: 5 },
      ),
    ]);
    const onStep = vi.fn();

    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client, onStep }));

    expect(outcome.reply).toBe("I couldn't do that.");
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.usage).toEqual({ inputTokens: 50, outputTokens: 5, cacheReadTokens: 0 });
    expect(outcome.error).toBeUndefined();
    expect(mcp.calls).toHaveLength(0);
    expect(onStep).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(mcp.closeCalls).toBe(1);
  });

  it("client throwing an error -> resolves with error set, non-empty reply, and closes MCP", async () => {
    const mcp = makeMcp();
    const client = failingClient(new Error("socket hang up"));

    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client }));

    expect(outcome.error).toBe("internal_error");
    expect(outcome.reply).toBe("Something went wrong during my turn.");
    expect(outcome.reply.length).toBeGreaterThan(0);
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.usage).toEqual(ZERO_USAGE);
    expect(mcp.closeCalls).toBe(1);
  });

  it("classifies SDK RateLimitError (and bare status 429) as rate limited", async () => {
    const mcp = makeMcp();
    const rateErr = new Anthropic.RateLimitError(429, undefined, "rate limited", new Headers());
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: failingClient(rateErr) }));
    expect(outcome.reply).toBe("I'm rate limited right now — try again in a moment.");
    expect(outcome.error).toBe("rate_limited");
    expect(outcome.usage).toEqual(ZERO_USAGE);
    expect(mcp.closeCalls).toBe(1);

    const mcp2 = makeMcp();
    const plain429 = Object.assign(new Error("Too Many Requests"), { status: 429 });
    const outcome2 = await runClaudeTurn(makeOpts({ mcp: mcp2, claudeClient: failingClient(plain429) }));
    expect(outcome2.reply).toBe("I'm rate limited right now — try again in a moment.");
    expect(outcome2.error).toBe("rate_limited");
  });

  it("classifies SDK APIConnectionError as a connection failure", async () => {
    const mcp = makeMcp();
    const connErr = new Anthropic.APIConnectionError({ message: "Connection error." });
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: failingClient(connErr) }));
    expect(outcome.reply).toBe("My brain connection failed. Try again.");
    expect(outcome.error).toBe("connection_error");
    expect(mcp.closeCalls).toBe(1);
  });

  it("classifies other SDK API errors with their message", async () => {
    const mcp = makeMcp();
    const apiErr = new Anthropic.InternalServerError(500, undefined, "server exploded", new Headers());
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: failingClient(apiErr) }));
    // The SDK formats APIError.message as "<status> <message>"; the reply surfaces it as-is.
    expect(apiErr.message).toBe("500 server exploded");
    expect(outcome.reply).toBe("My brain call failed: 500 server exploded");
    expect(outcome.error).toBe("api_error_500");
    expect(mcp.closeCalls).toBe(1);
  });

  it("handles a client whose stream() throws synchronously", async () => {
    const mcp = makeMcp();
    const client = {
      beta: {
        messages: {
          stream: () => {
            throw new Error("network down");
          },
        },
      },
    };
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client }));
    expect(outcome.error).toBe("internal_error");
    expect(outcome.reply).toBe("Something went wrong during my turn.");
    expect(mcp.closeCalls).toBe(1);
  });

  it("handles mcp.callTool throwing mid-turn without rejecting or leaking the session", async () => {
    const mcp = makeMcp(() => {
      throw new Error("mcp exploded");
    });
    const { client } = makeClaude([msg([toolUse("t1", "mine", { x: 1, y: 2, z: 3 })], "tool_use")]);

    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client }));

    expect(outcome.error).toBe("internal_error");
    expect(outcome.reply).toBe("Something went wrong during my turn.");
    expect(outcome.actionsUsed).toBe(0);
    expect(mcp.closeCalls).toBe(1);
  });

  it("request params sanity: model, adaptive thinking, effort, strict tools, cache_control, fallbacks", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([msg([textBlock("Hi.")], "end_turn")]);

    await runClaudeTurn(
      makeOpts({
        mcp,
        claudeClient: client,
        prompt: "Say hi.",
        budget: 7,
        turnNumber: 4,
        recentEvents: [],
      }),
    );

    expect(requests).toHaveLength(1);
    const p = requests[0];

    expect(p.model).toBe("claude-opus-5-5");
    expect(p.max_tokens).toBe(64000);
    expect(p.thinking).toEqual({ type: "adaptive" });
    expect(p.output_config).toEqual({ effort: "medium" });
    expect(p.tool_choice).toEqual({ type: "auto" });
    expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(p.fallbacks).toBe("default");

    // Tools: strict, schema-faithful, cache_control on the LAST tool only.
    expect(p.tools).toHaveLength(TOOL_DEFS.length);
    for (let i = 0; i < p.tools.length; i++) {
      const t = p.tools[i];
      expect(t.name).toBe(TOOL_DEFS[i].name);
      expect(t.description).toBe(TOOL_DEFS[i].description);
      expect(t.input_schema).toEqual(TOOL_DEFS[i].jsonSchema);
      expect(t.strict).toBe(true);
      if (i === p.tools.length - 1) {
        expect(t.cache_control).toEqual({ type: "ephemeral" });
      } else {
        expect(t.cache_control).toBeUndefined();
      }
    }

    // System: static text block with an ephemeral cache breakpoint.
    expect(Array.isArray(p.system)).toBe(true);
    expect(p.system).toHaveLength(1);
    expect(p.system[0].type).toBe("text");
    expect(p.system[0].text).toBe(buildSystemPrompt());
    expect(p.system[0].cache_control).toEqual({ type: "ephemeral" });

    // First user message: identity, task, status, inventory, budget, turn, events, observation.
    expect(p.messages).toHaveLength(1);
    expect(p.messages[0].role).toBe("user");
    const content = p.messages[0].content as string;
    expect(content).toContain('You are robot_1 ("Rusty"), accent color orange.');
    expect(content).toContain('TASK FROM PLAYER: "Say hi."');
    expect(content).toContain("STATUS: pos (66,9,61), facing west, tool_tier 1 (wood_pickaxe)");
    expect(content).toContain("INVENTORY: planks x4, wood_pickaxe x1");
    expect(content).toContain("ACTION BUDGET THIS TURN: 7");
    expect(content).toContain("TURN: #4");
    expect(content).toContain("RECENT EVENTS: (none)");
    expect(content).toContain(`SURROUNDINGS:\n${OBSERVE_TEXT}`);
  });

  it("uses config.model and config.effort for the request", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([msg([textBlock("ok")], "end_turn")]);
    await runClaudeTurn(
      makeOpts({
        mcp,
        claudeClient: client,
        config: makeConfig({ model: "claude-custom-model", effort: "high" }),
      }),
    );
    expect(requests[0].model).toBe("claude-custom-model");
    expect(requests[0].output_config).toEqual({ effort: "high" });
  });

  it("synthesizes a reply when the forced-summary call returns no text", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([
      msg([toolUse("t1", "mine", { x: 1, y: 2, z: 3 })], "tool_use"),
      msg([], "end_turn"),
    ]);
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client, budget: 1 }));
    expect(outcome.reply).toBe("I used 1 of 1 actions this turn.");
    expect(requests[1].tool_choice).toEqual({ type: "none" });
    expect(mcp.closeCalls).toBe(1);
  });

  it("does not charge actions for failed tool calls", async () => {
    const mcp = makeMcp((name) =>
      name === "move_to"
        ? JSON.stringify({ ok: false, cost: 0, error: { code: "UNREACHABLE", message: "No path." } })
        : defaultToolText(name, {}),
    );
    const { client } = makeClaude([
      msg([toolUse("t1", "move_to", { x: 1, z: 1 }), toolUse("t2", "inventory", {})], "tool_use"),
      msg([textBlock("Couldn't get there.")], "end_turn"),
    ]);
    const steps: StepEvent[] = [];
    const outcome = await runClaudeTurn(
      makeOpts({ mcp, claudeClient: client, onStep: (s) => steps.push(s) }),
    );
    expect(steps[0]).toMatchObject({
      tool: "move_to",
      ok: false,
      cost: 0,
      summary: "failed: UNREACHABLE - No path.",
    });
    expect(steps[1]).toMatchObject({ tool: "inventory", ok: true, cost: 0, summary: "checked inventory" });
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.reply).toBe("Couldn't get there.");
  });

  it("accepts tool_use blocks that carry `arguments` instead of `input`", async () => {
    const mcp = makeMcp();
    const call = { type: "tool_use", id: "toolu_arg", name: "say", arguments: { text: "Hi via arguments" } };
    const { client } = makeClaude([msg([call], "tool_use"), msg([textBlock("Said hi.")], "end_turn")]);
    const steps: StepEvent[] = [];
    const outcome = await runClaudeTurn(
      makeOpts({ mcp, claudeClient: client, onStep: (s) => steps.push(s) }),
    );
    expect(outcome.reply).toBe("Said hi.");
    expect(mcp.calls).toEqual([{ name: "say", args: { text: "Hi via arguments" } }]);
    expect(steps[0].args).toEqual({ text: "Hi via arguments" });
    expect(steps[0].chat).toBe("Hi via arguments");
  });

  it("unknown robot -> 'Unknown robot.' with error and no model call", async () => {
    const world = makeWorld({ robot: null });
    const mcp = makeMcp();
    const { client, requests } = makeClaude([]);

    const outcome = await runClaudeTurn(makeOpts({ world, mcp, claudeClient: client }));

    expect(outcome).toEqual({
      reply: "Unknown robot.",
      actionsUsed: 0,
      usage: ZERO_USAGE,
      error: "unknown robot",
    });
    expect(requests).toHaveLength(0);
    expect(mcp.listToolsCalls).toBe(0);
    expect(mcp.closeCalls).toBe(1);
  });

  it("returns 'Turn cancelled.' without calling the model when the signal is already aborted", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeClaude([]);
    const ac = new AbortController();
    ac.abort();

    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client, signal: ac.signal }));

    expect(outcome.reply).toBe("Turn cancelled.");
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.usage).toEqual(ZERO_USAGE);
    expect(requests).toHaveLength(0);
    expect(mcp.closeCalls).toBe(1);
  });

  it("stops before the forced-summary call when aborted after tools ran", async () => {
    const mcp = makeMcp();
    const ac = new AbortController();
    const { client, requests } = makeClaude([
      msg([toolUse("t1", "mine", { x: 1, y: 2, z: 3 })], "tool_use", {
        input_tokens: 10,
        output_tokens: 5,
      }),
    ]);

    const outcome = await runClaudeTurn(
      makeOpts({
        mcp,
        claudeClient: client,
        budget: 1,
        signal: ac.signal,
        onStep: () => ac.abort(),
      }),
    );

    expect(outcome.reply).toBe("Turn cancelled.");
    expect(outcome.actionsUsed).toBe(1);
    expect(outcome.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 });
    expect(requests).toHaveLength(1);
    expect(mcp.closeCalls).toBe(1);
  });

  it("empty response without max_tokens -> helpful fallback reply (not 'I used 0 of 10 actions')", async () => {
    const mcp = makeMcp();
    const { client } = makeClaude([msg([{ type: "thinking", thinking: "" }], "end_turn")]);
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client }));
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.reply).toContain("didn't do anything this turn");
    expect(outcome.reply).not.toContain("0 of 10 actions");
  });

  it("empty response cut off by max_tokens -> says it ran out of output room", async () => {
    const mcp = makeMcp();
    const { client } = makeClaude([msg([{ type: "thinking", thinking: "" }], "max_tokens")]);
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: client }));
    expect(outcome.reply).toContain("ran out of output room");
  });

  it("ask_robot runs a nested turn for the teammate, returns its reply, and emits robot-to-robot chat", async () => {
    const bolt = makeRobot({ id: "robot_2", name: "Bolt", color: "#4aa8ff", x: 62, z: 64 });
    const world = makeWorld({ robots: [makeRobot(), bolt] });
    const { client, requests } = makeClaude([
      msg([toolUse("a1", "ask_robot", { robot: "Bolt", message: "Mine a log please" })], "tool_use"),
      msg([toolUse("b1", "mine", { x: 1, y: 2, z: 3 })], "tool_use", { input_tokens: 5, output_tokens: 2 }),
      msg([textBlock("Mined a log.")], "end_turn", { input_tokens: 3, output_tokens: 1 }),
      msg([textBlock("Bolt mined a log for me.")], "end_turn"),
    ]);
    const steps: StepEvent[] = [];
    const outcome = await runClaudeTurn(
      makeOpts({
        world,
        claudeClient: client,
        mcpFactory: async () => makeMcp(),
        onStep: (s) => steps.push(s),
      }),
    );

    expect(outcome.reply).toBe("Bolt mined a log for me.");
    // 1 (the ask) + 1 (Bolt's mine) — Bolt's actions count in the turn total.
    expect(outcome.actionsUsed).toBe(2);
    expect(outcome.usage).toEqual({ inputTokens: 8, outputTokens: 3, cacheReadTokens: 0 });

    // Parent sees ask_robot in its tools; the nested (depth 1) turn does not.
    expect(requests[0].tools.some((t: any) => t.name === "ask_robot")).toBe(true);
    expect(requests[1].tools.some((t: any) => t.name === "ask_robot")).toBe(false);
    // Nested turn's first user message identifies the teammate who is asking.
    expect(JSON.stringify(requests[1].messages[0].content)).toContain("Your teammate Rusty asks: Mine a log please");
    // Parent's second call receives Bolt's reply as the tool result.
    const parentToolResult = requests[3].messages.at(-1).content[0];
    expect(parentToolResult.type).toBe("tool_result");
    expect(parentToolResult.content).toContain("Mined a log.");
    expect(parentToolResult.content).toContain('"robot":"Bolt"');

    // Step events: sender ask (cost 1) -> teammate step (cost 1, stamped robot_2) -> reply step (cost 0, robot_2)
    expect(steps.map((s) => [s.robotId ?? "robot_1", s.tool, s.cost])).toEqual([
      ["robot_1", "ask_robot", 1],
      ["robot_2", "mine", 1],
      ["robot_2", "ask_robot", 0],
    ]);
    expect(steps[0].chatLines).toEqual([{ robotId: "robot_1", to: "Bolt", text: "Mine a log please" }]);
    expect(steps[2].chatLines).toEqual([{ robotId: "robot_2", to: "Rusty", text: "Mined a log." }]);
  });

  it("ask_robot with an unknown teammate -> BAD_ARGUMENT result, no nested turn, costs 0", async () => {
    const world = makeWorld({ robots: [makeRobot(), makeRobot({ id: "robot_2", name: "Bolt" })] });
    const { client, requests } = makeClaude([
      msg([toolUse("a1", "ask_robot", { robot: "Nobody", message: "hi" })], "tool_use"),
      msg([textBlock("There is no such robot.")], "end_turn"),
    ]);
    const outcome = await runClaudeTurn(
      makeOpts({ world, claudeClient: client, mcpFactory: async () => makeMcp() }),
    );
    expect(requests).toHaveLength(2);
    expect(outcome.actionsUsed).toBe(0);
    expect(requests[1].messages.at(-1).content[0].content).toContain("No teammate named");
    expect(requests[1].messages.at(-1).content[0].content).toContain("Bolt (robot_2)");
  });

  it("a robot asked for help cannot ask other robots (depth guard)", async () => {
    const robots = [
      makeRobot(),
      makeRobot({ id: "robot_2", name: "Bolt" }),
      makeRobot({ id: "robot_3", name: "Pip" }),
    ];
    const world = makeWorld({ robots });
    const { client, requests } = makeClaude([
      msg([toolUse("a1", "ask_robot", { robot: "Bolt", message: "Get help" })], "tool_use"),
      msg([toolUse("a2", "ask_robot", { robot: "Pip", message: "Do it for me" })], "tool_use"),
      msg([textBlock("I can't ask others; I'll do it myself.")], "end_turn"),
      msg([textBlock("Bolt couldn't delegate.")], "end_turn"),
    ]);
    const outcome = await runClaudeTurn(
      makeOpts({ world, claudeClient: client, mcpFactory: async () => makeMcp() }),
    );
    expect(requests).toHaveLength(4);
    expect(outcome.reply).toBe("Bolt couldn't delegate.");
    expect(outcome.actionsUsed).toBe(1); // only the outer ask; the refused nested ask costs 0
    expect(requests[2].messages.at(-1).content[0].content).toContain("cannot ask other robots");
  });

  it("HTTP 402 / insufficient balance -> friendly billing reply with error 'billing_error'", async () => {
    const mcp = makeMcp();
    const err = { status: 402, name: "PaymentRequiredError", message: "402 Insufficient Balance (billing_error)" };
    const outcome = await runClaudeTurn(makeOpts({ mcp, claudeClient: failingClient(err) }));
    expect(outcome.error).toBe("billing_error");
    expect(outcome.reply.toLowerCase()).toContain("out of credit");
    expect(outcome.reply).toContain("402");
    expect(mcp.closeCalls).toBe(1);
  });

  it("ask_robot is limited to 6 requests per turn; the 7th is refused without starting a nested turn", async () => {
    const world = makeWorld({ robots: [makeRobot(), makeRobot({ id: "robot_2", name: "Bolt" })] });
    const responses: MockMessage[] = [];
    for (let k = 1; k <= 6; k++) {
      responses.push(msg([toolUse(`a${k}`, "ask_robot", { robot: "Bolt", message: `task ${k}` })], "tool_use"));
      responses.push(msg([textBlock(`ok ${k}`)], "end_turn"));
    }
    responses.push(msg([toolUse("a7", "ask_robot", { robot: "Bolt", message: "task 7" })], "tool_use"));
    responses.push(msg([textBlock("Finished myself.")], "end_turn"));
    const { client, requests } = makeClaude(responses);
    const outcome = await runClaudeTurn(
      makeOpts({ world, claudeClient: client, mcpFactory: async () => makeMcp() }),
    );
    expect(outcome.reply).toBe("Finished myself.");
    expect(outcome.actionsUsed).toBe(6);
    expect(requests).toHaveLength(14);
    expect(requests[13].messages.at(-1).content[0].content).toContain("already asked teammates 6 times");
  });

  it("runTurn dispatches brain 'claude' to the Claude runner", async () => {
    const mcp = makeMcp();
    const { client } = makeClaude([msg([textBlock("Dispatched.")], "end_turn")]);
    const outcome = await runTurn(makeOpts({ mcp, claudeClient: client, brain: "claude" }));
    expect(outcome.reply).toBe("Dispatched.");
  });
});

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

describe("prompt", () => {
  it("buildSystemPrompt is static, deterministic, and built from the shared registries", () => {
    const a = buildSystemPrompt();
    const b = buildSystemPrompt();
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(500);

    // Every solid block appears with its letter, tier, drops and break time.
    for (const block of BLOCKS.filter((x) => x.id !== AIR)) {
      expect(a).toContain(`- ${block.name} (${block.letter}): min tool tier:`);
    }
    expect(a).toContain(
      "- bedrock (B): min tool tier: unbreakable; drops: nothing; break time: unbreakable",
    );
    expect(a).toContain(
      "- stone (S): min tool tier: 1 (wood_pickaxe); drops: cobblestone x1; break time: 3s (pickaxe speed: wood x2, stone x4)",
    );
    expect(a).toContain(
      "- iron_ore (I): min tool tier: 2 (stone_pickaxe); drops: iron_ore x1; break time: 3s (pickaxe speed: wood x2, stone x4)",
    );
    expect(a).toContain("- leaves (V): min tool tier: 0 (bare hands); drops: nothing; break time: 0.2s");

    // Every recipe appears in describeRecipe() form.
    for (const recipe of Object.values(RECIPES)) {
      expect(a).toContain(describeRecipe(recipe));
    }

    // Key rules and guidance.
    expect(a).toContain("+X is east");
    expect(a).toContain("+Y is up");
    expect(a).toContain("+Z is south");
    expect(a).toContain("north is -Z");
    expect(a).toContain("bare hands = 0, wood_pickaxe = 1, stone_pickaxe = 2");
    expect(a).toContain("Reach is 4.5 blocks");
    expect(a).toContain("at most 8 steps per call");
    expect(a).toContain("Other robots and the player block the path");
    expect(a).toContain("face-adjacent");
    expect(a).toContain("not inside any robot or the player");
    expect(a).toContain("`observe` and `inventory` are free");
    expect(a).toContain("costs 1 action");
    expect(a).toContain("Failed calls cost 0 actions");
    expect(a).toContain("human player character may be nearby");
    expect(a).toContain("PLAYERS");
    expect(a).toContain("Use `observe` and `inventory` freely");
    expect(a).toContain("Do not repeat a failed call unchanged");
    expect(a).toContain("say so plainly");
    expect(a).toContain("one-or-two-sentence summary");
    expect(a).toContain("`say`");

    // Static: no robot names, no timestamps.
    expect(a).not.toContain("Rusty");
    expect(a).not.toContain("robot_1");
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });

  it("buildFirstUserMessage matches the documented format exactly", () => {
    const robot = makeRobot({ inventory: { log: 3, planks: 4 } });
    const text = buildFirstUserMessage({
      robot,
      prompt: "Chop the nearest tree and craft planks.",
      budget: 10,
      turnNumber: 4,
      recentEvents: [],
      observation: "SELF robot_1 @ (66, 9, 61)",
      teammates: [
        { id: "robot_2", name: "Bolt" },
        { id: "robot_3", name: "Pip" },
      ],
    });

    expect(text).toBe(
      [
        'You are robot_1 ("Rusty"), accent color orange.',
        'TASK FROM PLAYER: "Chop the nearest tree and craft planks."',
        "TEAMMATES: Bolt (robot_2), Pip (robot_3)",
        "",
        "STATUS: pos (66,9,61), facing west, tool_tier 0 (bare hands)",
        "INVENTORY: log x3, planks x4",
        "ACTION BUDGET THIS TURN: 10",
        "TURN: #4",
        "RECENT EVENTS: (none)",
        "",
        "SURROUNDINGS:",
        "SELF robot_1 @ (66, 9, 61)",
      ].join("\n"),
    );
  });

  it("buildFirstUserMessage handles empty inventory, recent events and a pickaxe tier", () => {
    const robot = makeRobot({ inventory: {}, facing: "east" });
    const text = buildFirstUserMessage({
      robot,
      prompt: "  Dig a hole.  ",
      budget: 3,
      turnNumber: 1,
      recentEvents: [
        "player placed planks at (64,9,59)",
        "robot Rusty: mined log at (66,8,61)",
      ],
      observation: "OBS",
    });
    expect(text).toContain('TASK FROM PLAYER: "Dig a hole."');
    expect(text).toContain("STATUS: pos (66,9,61), facing east, tool_tier 0 (bare hands)");
    expect(text).toContain("INVENTORY: (empty)");
    expect(text).toContain("ACTION BUDGET THIS TURN: 3");
    expect(text).toContain("TURN: #1");
    expect(text).toContain(
      "RECENT EVENTS: player placed planks at (64,9,59); robot Rusty: mined log at (66,8,61)",
    );

    const tooled = buildFirstUserMessage({
      robot: makeRobot({ name: "Bolt", color: "#4aa8ff", inventory: { stone_pickaxe: 1, cobblestone: 12 } }),
      prompt: "Mine iron.",
      budget: 10,
      turnNumber: 2,
      recentEvents: [],
      observation: "OBS",
    });
    expect(tooled).toContain('You are robot_1 ("Bolt"), accent color blue.');
    expect(tooled).toContain("tool_tier 2 (stone_pickaxe)");
    expect(tooled).toContain("INVENTORY: cobblestone x12, stone_pickaxe x1");
  });
});

// ---------------------------------------------------------------------------
// Tool conversion & summaries
// ---------------------------------------------------------------------------

describe("tools", () => {
  it("toAnthropicTools: strict defs with cache_control on the last tool only", () => {
    const tools: McpToolInfo[] = TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.jsonSchema,
    }));
    const out = toAnthropicTools(tools);
    expect(out).toHaveLength(tools.length);
    out.forEach((t, i) => {
      expect(t.name).toBe(tools[i].name);
      expect(t.description).toBe(tools[i].description);
      expect(t.input_schema).toEqual(tools[i].inputSchema);
      expect(t.strict).toBe(true);
      if (i === out.length - 1) expect(t.cache_control).toEqual({ type: "ephemeral" });
      else expect(t.cache_control).toBeUndefined();
    });
    expect(toAnthropicTools([])).toEqual([]);
  });

  it("summarizeToolResult: observe is summarized without JSON parsing", () => {
    expect(summarizeToolResult("observe", { radius: 2 }, "not json at all")).toEqual({
      ok: true,
      cost: 0,
      summary: "observed surroundings",
    });
  });

  it("summarizeToolResult: success summaries for every tool", () => {
    const ok = (data: Record<string, unknown>, cost: 0 | 1 = 1) => JSON.stringify({ ok: true, cost, data });

    expect(
      summarizeToolResult(
        "move_to",
        { x: 66, z: 61 },
        ok({ moved_to: [66, 9, 61], arrived: true, steps_left: 0 }),
      ),
    ).toEqual({ ok: true, cost: 1, summary: "moved to (66,9,61), arrived" });

    expect(
      summarizeToolResult(
        "move_to",
        { x: 70, z: 61 },
        ok({ moved_to: [70, 9, 61], arrived: false, steps_left: 3 }),
      ),
    ).toEqual({ ok: true, cost: 1, summary: "moved to (70,9,61), 3 steps left" });

    expect(
      summarizeToolResult("mine", { x: 66, y: 8, z: 61 }, ok({ block: "log", dropped: [], inventory_delta: {} })),
    ).toEqual({ ok: true, cost: 1, summary: "mined log at (66,8,61)" });

    expect(
      summarizeToolResult(
        "place",
        { x: 67, y: 9, z: 61, block: "planks" },
        ok({ placed: { x: 67, y: 9, z: 61, block: "planks" } }),
      ),
    ).toEqual({ ok: true, cost: 1, summary: "placed planks at (67,9,61)" });

    expect(
      summarizeToolResult("craft", { recipe: "planks", count: 2 }, ok({ recipe: "planks", count: 2 })),
    ).toEqual({ ok: true, cost: 1, summary: "crafted planks x2" });

    const say = summarizeToolResult("say", { text: "Hello there" }, ok({ sent: true }));
    expect(say).toEqual({ ok: true, cost: 1, summary: 'said: "Hello there"', chat: "Hello there" });

    expect(summarizeToolResult("inventory", {}, ok({ items: {} }, 0))).toEqual({
      ok: true,
      cost: 0,
      summary: "checked inventory",
    });
  });

  it("summarizeToolResult: failures are ok:false with cost 0 and code - message", () => {
    const text = JSON.stringify({
      ok: false,
      cost: 0,
      error: {
        code: "OUT_OF_REACH",
        message: "Block (70,9,58) is 6.2 blocks away; reach is 4.5.",
      },
    });
    expect(summarizeToolResult("mine", { x: 70, y: 9, z: 58 }, text)).toEqual({
      ok: false,
      cost: 0,
      summary: "failed: OUT_OF_REACH - Block (70,9,58) is 6.2 blocks away; reach is 4.5.",
    });

    // Even a malformed failure claiming cost 1 is treated as cost 0.
    const bogus = JSON.stringify({ ok: false, cost: 1, error: { code: "BLOCKED", message: "Path blocked." } });
    const res = summarizeToolResult("move_to", { x: 1, z: 1 }, bogus);
    expect(res.ok).toBe(false);
    expect(res.cost).toBe(0);
  });

  it("summarizeToolResult: malformed output -> invalid tool output", () => {
    for (const bad of ["not json", "", "null", "42", '"hello"', "[]", '{"foo":1}', '{"ok":"yes"}']) {
      expect(summarizeToolResult("mine", { x: 1, y: 2, z: 3 }, bad)).toEqual({
        ok: false,
        cost: 0,
        summary: "invalid tool output",
      });
    }
  });

  it("summarizeToolResult: long failure messages are truncated to ~160 chars", () => {
    const long = JSON.stringify({
      ok: false,
      cost: 0,
      error: { code: "BAD_ARGUMENT", message: "x".repeat(400) },
    });
    const res = summarizeToolResult("place", {}, long);
    expect(res.ok).toBe(false);
    expect(res.summary.length).toBeLessThanOrEqual(160);
    expect(res.summary.endsWith("...")).toBe(true);
    expect(res.summary.startsWith("failed: BAD_ARGUMENT - x")).toBe(true);
  });
});
