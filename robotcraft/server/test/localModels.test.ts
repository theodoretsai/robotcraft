/**
 * Tests for the local open-weight models brain (`BRAIN=local-models`):
 *  - compact skillset & tactical context (skillset.ts)
 *  - OpenAI-compatible local models client, multi-format tool parsing, discovery & pull (localModels.ts)
 *  - runLocalModelTurn loop, prompt-mode fallback, max_tokens recovery, loop guards & ask_robot (runner.ts)
 *  - loadConfig defaults & overrides (config.ts)
 */
import { describe, expect, it } from "vitest";
import { ACTIONS_PER_TURN, AIR, BLOCKS, RECIPES, TOOL_DEFS, describeRecipe } from "shared";
import type { PlayerInfo, RobotInfo } from "shared";
import type {
  Config,
  IWorldSim,
  McpSession,
  McpToolInfo,
  RunTurnOptions,
  StepEvent,
} from "../src/contracts.ts";
import { loadConfig } from "../src/config.ts";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import {
  buildLocalFirstUserMessage,
  buildLocalSystemPrompt,
  computeCraftableHints,
  extractNearbyResourceHints,
  parseSurfaceGrid,
} from "../src/agent/skillset.ts";
import {
  DEFAULT_LOCAL_MODELS_BASE_URL,
  DEFAULT_LOCAL_MODELS_MAX_TOKENS,
  DEFAULT_LOCAL_MODELS_MODEL,
  LocalModelsApiError,
  LocalModelsConnectionError,
  callLocalModel,
  checkLocalModelsHealth,
  createLocalModelsClient,
  findListedModelName,
  listLocalModels,
  normalizeBaseUrl,
  parseFallbackToolCalls,
  pullLocalModel,
  stripThinkingTags,
} from "../src/agent/localModels.ts";
import type { LocalModelsClient, OpenAiChatCompletion } from "../src/agent/localModels.ts";
import { clearPromptModeModelCache, runLocalModelTurn, runTurn } from "../src/agent/runner.ts";
import { toOpenAiTools } from "../src/agent/tools.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OBSERVE_TEXT = [
  "SELF robot_1 @ (66, 9, 61) facing west(-x) | tool_tier: 0 (bare hands)",
  "INVENTORY: log x2, planks x3",
  "SURFACE (topmost non-leaf block per column, block@y, * = leaves overhead), radius 2:",
  "          x=64   x=65   x=66   x=67   x=68",
  "  z=59    G@8    G@8    S@8    G@8    G@8",
  "  z=60    G@8    L@12*  G@8    O@8    G@8",
  "  z=61    G@8    G@8    @8     G@8    I@8",
  "LEGEND: G=grass L=log S=stone O=coal_ore I=iron_ore",
  "NOTE: * marks columns with tree leaves overhead; the block shown is what lies beneath them (a trunk shows as L@y*).",
  "ROBOTS: Bolt @ (68, 9, 60)",
  "PLAYERS: Alex @ (64, 9, 60), 2 blocks away",
].join("\n");

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 8787,
    model: DEFAULT_LOCAL_MODELS_MODEL,
    effort: "medium",
    actionsPerTurn: ACTIONS_PER_TURN,
    moveMaxSteps: 8,
    maxRobots: 3,
    dailyTurnCap: 200,
    brain: "local-models",
    dbPath: ":memory:",
    seed: 1337,
    saveIntervalMs: 5000,
    localModels: {
      baseUrl: DEFAULT_LOCAL_MODELS_BASE_URL,
      model: DEFAULT_LOCAL_MODELS_MODEL,
      apiKey: "",
      temperature: 0.2,
      maxTokens: DEFAULT_LOCAL_MODELS_MAX_TOKENS,
    },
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
    inventory: { log: 2, planks: 3 },
    ...overrides,
  };
}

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
    rev: 1,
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
      rev: 1,
      blocks: new Uint8Array(0),
      robots,
      player,
    }),
  };
}

type ToolHandler = (name: string, args: Record<string, unknown>) => string | Promise<string>;

function defaultToolText(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "observe":
      return OBSERVE_TEXT;
    case "inventory":
      return JSON.stringify({
        ok: true,
        cost: 0,
        data: { items: { log: 2, planks: 3 }, tool_tier: 0, pos: [66, 9, 61], facing: "west" },
      });
    case "move_to":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { moved_to: [66, 9, 60], arrived: true, steps_left: 0 },
      });
    case "mine":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { block: "log", dropped: [{ item: "log", count: 1 }] },
      });
    case "place":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { placed: args },
      });
    case "craft":
      return JSON.stringify({
        ok: true,
        cost: 1,
        data: { recipe: args.recipe, count: args.count },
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
    closeCalls: 0,
    async listTools() {
      return tools;
    },
    async callTool(name, args) {
      calls.push({ name, args: { ...args } });
      return { text: handler ? await handler(name, args) : defaultToolText(name, args) };
    },
    async close() {
      mcp.closeCalls++;
    },
  };
  return mcp;
}

type MockCompletionStep =
  | OpenAiChatCompletion
  | ((body: Record<string, unknown>) => OpenAiChatCompletion | Promise<OpenAiChatCompletion>);

function makeMockLocalClient(steps: MockCompletionStep[]) {
  const requests: Array<Record<string, unknown>> = [];
  let index = 0;
  const client: LocalModelsClient = {
    async createChatCompletion(body) {
      const snapshot = JSON.parse(JSON.stringify(body));
      requests.push(snapshot);
      if (index >= steps.length) throw new Error(`unexpected local-models call #${index + 1}`);
      const step = steps[index++];
      return typeof step === "function" ? step(snapshot) : step;
    },
  };
  return { client, requests };
}

function textReply(
  content: string,
  finishReason = "stop",
  usage: OpenAiChatCompletion["usage"] = {},
): OpenAiChatCompletion {
  return {
    choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
    usage,
  };
}

function toolReply(
  toolCalls: Array<{ id?: string; name: string; arguments: unknown }>,
  content: string | null = null,
  usage: OpenAiChatCompletion["usage"] = {},
): OpenAiChatCompletion {
  return {
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content,
          tool_calls: toolCalls.map((tc, i) => ({
            id: tc.id ?? `call_${i + 1}`,
            type: "function",
            function: {
              name: tc.name,
              arguments: tc.arguments,
            },
          })),
        },
      },
    ],
    usage,
  };
}

function makeOpts(overrides: Partial<RunTurnOptions> = {}): RunTurnOptions {
  return {
    world: makeWorld(),
    robotId: "robot_1",
    prompt: "Chop a nearby tree and craft planks.",
    turnId: "turn_local_0",
    budget: 10,
    brain: "local-models",
    recentEvents: ["player placed planks at (64,9,59)"],
    turnNumber: 2,
    config: makeConfig(),
    paceScale: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Compact skillset & tactical context
// ---------------------------------------------------------------------------

describe("skillset (compact local prompt & context)", () => {
  it("buildLocalSystemPrompt is static, significantly shorter than the Claude prompt, and covers all rules + playbooks", () => {
    const localPrompt = buildLocalSystemPrompt();
    const claudePrompt = buildSystemPrompt();

    expect(localPrompt).toBe(buildLocalSystemPrompt());
    expect(localPrompt.length).toBeLessThan(claudePrompt.length * 0.65);

    for (const b of BLOCKS.filter((x) => x.id !== AIR)) {
      expect(localPrompt).toContain(`${b.name}(${b.letter}`);
    }
    for (const r of Object.values(RECIPES)) {
      expect(localPrompt).toContain(describeRecipe(r));
    }

    expect(localPrompt).toContain("128 x 48 x 128");
    expect(localPrompt).toContain("feet");
    expect(localPrompt).toContain("head");
    expect(localPrompt).toContain("SKILLSET");
    expect(localPrompt).toContain("EXPLORE:");
    expect(localPrompt).toContain("HARVEST WOOD:");
    expect(localPrompt).toContain("UPGRADE TOOLS:");
    expect(localPrompt).toContain("MINE STONE/ORE:");
    expect(localPrompt).toContain("BUILD:");
    expect(localPrompt).toContain("OUT_OF_REACH");
    expect(localPrompt).toContain("NOT_ADJACENT");
    expect(localPrompt).toContain("TOO_HARD");
    expect(localPrompt).not.toContain("Rusty");
    expect(localPrompt).not.toContain("robot_1");
  });

  it("computeCraftableHints computes currently craftable recipes and max batch counts", () => {
    expect(computeCraftableHints({})).toEqual([]);
    expect(computeCraftableHints({ log: 2, planks: 3 })).toEqual(["planks (up to x2)", "stick (up to x1)"]);
    expect(computeCraftableHints({ planks: 5, stick: 2, cobblestone: 6 })).toEqual([
      "stick (up to x2)",
      "wood_pickaxe (up to x1)",
      "stone_pickaxe (up to x1)",
    ]);
    expect(computeCraftableHints({ log: 20 })).toEqual(["planks (up to x8)"]);
  });

  it("parseSurfaceGrid and extractNearbyResourceHints extract exact (x,y,z) resource coordinates", () => {
    const cells = parseSurfaceGrid(OBSERVE_TEXT);
    expect(cells.length).toBeGreaterThan(10);
    expect(cells.find((c) => c.letter === "L")).toEqual({
      letter: "L",
      x: 65,
      y: 12,
      z: 60,
      leavesAbove: true,
    });

    const hints = extractNearbyResourceHints(OBSERVE_TEXT, { x: 66, y: 9, z: 61 });
    expect(hints).toEqual([
      "logs/trunks: (65,12,60)*",
      "stone: (66,8,59)",
      "coal_ore: (67,8,60)",
      "iron_ore: (68,8,61)",
    ]);
  });

  it("buildLocalFirstUserMessage includes explicit body y-levels, craftable hints, and visible targets", () => {
    const text = buildLocalFirstUserMessage({
      robot: makeRobot(),
      prompt: "Craft sticks and chop the log.",
      budget: 10,
      turnNumber: 3,
      recentEvents: ["player broke grass"],
      observation: OBSERVE_TEXT,
      teammates: [{ id: "robot_2", name: "Bolt" }],
    });

    expect(text).toContain('ROBOT: robot_1 ("Rusty") | TEAMMATES: Bolt (robot_2)');
    expect(text).toContain('TASK: "Craft sticks and chop the log."');
    expect(text).toContain("pos=(66,9,61) [feet y=9, head y=10, floor y=8]");
    expect(text).toContain("CRAFTABLE NOW: planks (up to x2), stick (up to x1)");
    expect(text).toContain("VISIBLE TARGETS: logs/trunks: (65,12,60)* | stone: (66,8,59)");
    expect(text).toContain("SURROUNDINGS:\n" + OBSERVE_TEXT);
  });
});

// ---------------------------------------------------------------------------
// Local models client & parsing
// ---------------------------------------------------------------------------

describe("local-models client & tool conversion", () => {
  it("toOpenAiTools converts MCP tool definitions to OpenAI function tools", () => {
    const mcpTools: McpToolInfo[] = TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.jsonSchema,
    }));
    const openAi = toOpenAiTools(mcpTools);
    expect(openAi).toHaveLength(TOOL_DEFS.length);
    expect(openAi[0]).toEqual({
      type: "function",
      function: {
        name: TOOL_DEFS[0].name,
        description: TOOL_DEFS[0].description,
        parameters: TOOL_DEFS[0].jsonSchema,
      },
    });
  });

  it("stripThinkingTags removes closed and unclosed truncated <think> blocks cleanly", () => {
    expect(stripThinkingTags("<think>planning coordinates</think>\nDone mining!")).toBe("Done mining!");
    expect(stripThinkingTags("<think>truncated internal reasoning without closing tag")).toBe("");
    expect(stripThinkingTags("Prefix <think>unclosed tail")).toBe("Prefix");
    expect(stripThinkingTags("Plain reply")).toBe("Plain reply");
  });

  it("parseFallbackToolCalls parses classic [TOOL_CALLS] JSON and Tekken name[ARGS]{...} payloads", () => {
    const raw =
      'Let me look around. [TOOL_CALLS] [{"name":"observe","arguments":{"radius":4}},{"name":"move_to","arguments":{"x":65,"z":60}}]';
    const res = parseFallbackToolCalls(raw);
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[0]).toMatchObject({ name: "observe", args: { radius: 4 } });
    expect(res.toolCalls[1]).toMatchObject({ name: "move_to", args: { x: 65, z: 60 } });
    expect(res.cleanedText).toBe("Let me look around.");

    const tekken = 'say[ARGS]{"text": "Hello, Alex!"}inventory[ARGS]{}';
    const res2 = parseFallbackToolCalls(tekken);
    expect(res2.toolCalls).toHaveLength(2);
    expect(res2.toolCalls[0]).toMatchObject({ name: "say", args: { text: "Hello, Alex!" } });
    expect(res2.toolCalls[1]).toMatchObject({ name: "inventory", args: {} });
    expect(res2.cleanedText).toBe("");

    const tekkenPrefixed =
      '[TOOL_CALLS]move_to[ARGS]{"x":65,"z":60}[TOOL_CALLS]mine[ARGS]{"x":65,"y":9,"z":60}';
    const res3 = parseFallbackToolCalls(tekkenPrefixed);
    expect(res3.toolCalls).toHaveLength(2);
    expect(res3.toolCalls[0]).toMatchObject({ name: "move_to", args: { x: 65, z: 60 } });
    expect(res3.toolCalls[1]).toMatchObject({ name: "mine", args: { x: 65, y: 9, z: 60 } });
  });

  it("parseFallbackToolCalls supports <tool_call> XML, fenced JSON, parameter aliases, and integer string coercion", () => {
    const allowed = new Set(["observe", "move_to", "mine", "say"]);

    const xml =
      '<think>I should check around first</think><tool_call>{"name":"move_to","arguments":{"x":"65","z":"60"}}</tool_call><tool_call>{"name":"observe","arguments":{"radius":"4"}}</tool_call>';
    const r1 = parseFallbackToolCalls(xml, allowed);
    expect(r1.toolCalls).toHaveLength(2);
    expect(r1.toolCalls[0]).toMatchObject({ name: "move_to", args: { x: 65, z: 60 } });
    expect(r1.toolCalls[1]).toMatchObject({ name: "observe", args: { radius: 4 } });

    const fenced = 'Sure!\n```json\n{"tool":"say","args":{"text":"Hello from Gemma!"}}\n```';
    const r2 = parseFallbackToolCalls(fenced, allowed);
    expect(r2.toolCalls).toHaveLength(1);
    expect(r2.toolCalls[0]).toMatchObject({ name: "say", args: { text: "Hello from Gemma!" } });

    const standalone = '{"name":"mine","parameters":{"x":65,"y":9,"z":60}}';
    const r3 = parseFallbackToolCalls(standalone, allowed);
    expect(r3.toolCalls).toHaveLength(1);
    expect(r3.toolCalls[0]).toMatchObject({ name: "mine", args: { x: 65, y: 9, z: 60 } });

    const unrelated = '{"name":"not_a_tool","arguments":{"a":1}}';
    expect(parseFallbackToolCalls(unrelated, allowed).toolCalls).toHaveLength(0);
  });

  it("callLocalModel omits tools on toolChoice='none', passes reasoning_effort, and parses object/string args", async () => {
    const { client, requests } = makeMockLocalClient([
      toolReply([
        { id: "c1", name: "move_to", arguments: '{"x":65,"z":60}' },
        { id: "c2", name: "observe", arguments: { radius: 3 } },
      ]),
      textReply("<think>summarizing</think>All done.", "stop", {
        prompt_tokens: 300,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 100 },
      }),
    ]);

    const tools = toOpenAiTools(
      TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.jsonSchema })),
    );

    const first = await callLocalModel({
      client,
      model: DEFAULT_LOCAL_MODELS_MODEL,
      messages: [{ role: "user", content: "hi" }],
      tools,
      reasoningEffort: "medium",
    });
    expect(first.toolCalls).toHaveLength(2);
    expect(first.toolCalls[0].args).toEqual({ x: 65, z: 60 });
    expect(first.toolCalls[1].args).toEqual({ radius: 3 });
    expect(requests[0].tools).toHaveLength(TOOL_DEFS.length);
    expect(requests[0].tool_choice).toBe("auto");
    expect(requests[0].reasoning_effort).toBe("medium");

    const second = await callLocalModel({
      client,
      model: DEFAULT_LOCAL_MODELS_MODEL,
      messages: [{ role: "user", content: "summarize" }],
      tools,
      toolChoice: "none",
    });
    expect(second.text).toBe("All done.");
    expect(second.usage).toEqual({ inputTokens: 300, outputTokens: 20, cacheReadTokens: 100 });
    expect(requests[1].tools).toBeUndefined();
    expect(requests[1].tool_choice).toBeUndefined();
  });

  it("createLocalModelsClient maps network failures, HTTP errors, and timeouts", async () => {
    const connClient = createLocalModelsClient({
      baseUrl: "http://localhost:11434/v1/",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(connClient.createChatCompletion({ model: "m", messages: [] })).rejects.toBeInstanceOf(
      LocalModelsConnectionError,
    );

    const apiClient = createLocalModelsClient({
      baseUrl: "http://localhost:11434/v1",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'model "qwen3:999b" not found' } }), {
          status: 404,
        }),
    });
    await expect(apiClient.createChatCompletion({ model: "qwen3:999b", messages: [] })).rejects.toMatchObject({
      name: "LocalModelsApiError",
      status: 404,
      message: 'model "qwen3:999b" not found',
    });

    const slowClient = createLocalModelsClient({
      baseUrl: "http://localhost:11434/v1",
      timeoutMs: 25,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    });
    await expect(
      slowClient.createChatCompletion({ model: "gemma4:26b", messages: [] }),
    ).rejects.toMatchObject({
      name: "LocalModelsConnectionError",
      message: expect.stringContaining("timed out"),
    });
  });

  it("checkLocalModelsHealth detects reachable server and available/missing model", async () => {
    const ok = await checkLocalModelsHealth({
      baseUrl: "http://localhost:11434/v1",
      model: "gemma4:26b",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/tags")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "gemma4:26b",
                  size: 16_100_000_000,
                  details: { parameter_size: "26B", quantization_level: "Q4_K_M" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    expect(ok).toEqual({
      reachable: true,
      modelAvailable: true,
      availableModels: ["gemma4:26b"],
      modelEntries: [
        {
          name: "gemma4:26b",
          sizeBytes: 16_100_000_000,
          parameterSize: "26B",
          quantization: "Q4_K_M",
        },
      ],
    });

    const missing = await checkLocalModelsHealth({
      baseUrl: "http://localhost:11434/v1",
      model: DEFAULT_LOCAL_MODELS_MODEL,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/tags")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ data: [{ id: "llama3:latest" }] }), { status: 200 });
      },
    });
    expect(missing.reachable).toBe(true);
    expect(missing.modelAvailable).toBe(false);
    expect(missing.availableModels).toEqual(["llama3:latest"]);
  });

  it("normalizeBaseUrl and findListedModelName handle common host/tag variations", () => {
    expect(normalizeBaseUrl("http://localhost:11434")).toBe("http://localhost:11434/v1");
    expect(normalizeBaseUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1");
    expect(normalizeBaseUrl("127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeBaseUrl("http://localhost:8000/v1")).toBe("http://localhost:8000/v1");

    const names = ["gemma4:26b", "gemma2:latest", "qwen3:14b"];
    expect(findListedModelName("GEMMA4:26B", names)).toBe("gemma4:26b");
    expect(findListedModelName("gemma2", names)).toBe("gemma2:latest");
    expect(findListedModelName("missing", names)).toBeNull();
  });

  it("pullLocalModel streams NDJSON progress and listLocalModels parses /api/tags", async () => {
    const progress: Array<{ status: string; percent?: number }> = [];
    const ndjson = [
      JSON.stringify({ status: "pulling manifest" }),
      JSON.stringify({ status: "downloading", completed: 50, total: 100 }),
      JSON.stringify({ status: "success", completed: 100, total: 100 }),
    ].join("\n");

    await pullLocalModel({
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:14b",
      onProgress: (p) => progress.push({ status: p.status, percent: p.percent }),
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("http://localhost:11434/api/pull");
        expect(JSON.parse(String(init?.body))).toMatchObject({ model: "qwen3:14b", stream: true });
        return new Response(ndjson, { status: 200 });
      },
    });
    expect(progress).toEqual([
      { status: "pulling manifest", percent: undefined },
      { status: "downloading", percent: 50 },
      { status: "success", percent: 100 },
    ]);

    await expect(
      pullLocalModel({
        baseUrl: "http://localhost:11434/v1",
        model: "nonexistent:model",
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: "pull model manifest: file does not exist" }) + "\n", {
            status: 200,
          }),
      }),
    ).rejects.toBeInstanceOf(LocalModelsApiError);

    const tags = await listLocalModels({
      baseUrl: "http://localhost:11434/v1",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "gemma2:latest", size: 5_400_000_000 }, { name: "qwen3:14b", size: 9_000_000_000 }],
          }),
          { status: 200 },
        ),
    });
    expect(tags.reachable).toBe(true);
    expect(tags.models.map((m) => m.name)).toEqual(["gemma2:latest", "qwen3:14b"]);
  });
});

// ---------------------------------------------------------------------------
// runLocalModelTurn
// ---------------------------------------------------------------------------

describe("runLocalModelTurn", () => {
  it("executes MCP tool calls sequentially, strips <think>, and accumulates usage", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      toolReply(
        [
          { id: "tc_1", name: "move_to", arguments: '{"x":65,"z":60}' },
          { id: "tc_2", name: "mine", arguments: '{"x":65,"y":9,"z":60}' },
        ],
        "<think>Walk next to trunk then mine</think>",
        { prompt_tokens: 400, completion_tokens: 45 },
      ),
      textReply("<think>Done!</think>Walked over and mined a log.", "stop", {
        prompt_tokens: 480,
        completion_tokens: 15,
        prompt_tokens_details: { cached_tokens: 350 },
      }),
    ]);
    const steps: StepEvent[] = [];

    const outcome = await runLocalModelTurn(
      makeOpts({ mcp, localModelsClient: client, onStep: (s) => steps.push(s) }),
    );

    expect(outcome.reply).toBe("Walked over and mined a log.");
    expect(outcome.actionsUsed).toBe(2);
    expect(outcome.error).toBeUndefined();
    expect(outcome.usage).toEqual({ inputTokens: 880, outputTokens: 60, cacheReadTokens: 350 });
    expect(mcp.calls).toEqual([
      { name: "move_to", args: { x: 65, z: 60 } },
      { name: "mine", args: { x: 65, y: 9, z: 60 } },
    ]);
    expect(steps.map((s) => s.tool)).toEqual(["move_to", "mine"]);
    expect(mcp.closeCalls).toBe(1);

    expect((requests[0].messages as any[])[0].role).toBe("system");
    expect((requests[0].messages as any[])[0].content).toBe(buildLocalSystemPrompt());
    const toolMsgs = (requests[1].messages as any[]).filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0]).toMatchObject({ role: "tool", tool_call_id: "tc_1", name: "move_to" });
    expect(toolMsgs[1]).toMatchObject({ role: "tool", tool_call_id: "tc_2", name: "mine" });
  });

  it("handles raw [TOOL_CALLS] text fallback seamlessly", async () => {
    const mcp = makeMcp();
    const { client } = makeMockLocalClient([
      textReply('[TOOL_CALLS] [{"name":"craft","arguments":{"recipe":"planks","count":2}}]'),
      textReply("Crafted 8 planks."),
    ]);
    const outcome = await runLocalModelTurn(makeOpts({ mcp, localModelsClient: client }));
    expect(outcome.reply).toBe("Crafted 8 planks.");
    expect(outcome.actionsUsed).toBe(1);
    expect(mcp.calls).toEqual([{ name: "craft", args: { recipe: "planks", count: 2 } }]);
  });

  it("recovers gracefully from malformed JSON tool arguments without crashing", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      toolReply([{ id: "bad_1", name: "move_to", arguments: "{x: 65" }]),
      textReply("Fixed my tool call."),
    ]);
    const steps: StepEvent[] = [];
    const outcome = await runLocalModelTurn(
      makeOpts({ mcp, localModelsClient: client, onStep: (s) => steps.push(s) }),
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.actionsUsed).toBe(0);
    expect(mcp.calls).toHaveLength(0);
    expect(steps[0]).toMatchObject({ tool: "move_to", ok: false, cost: 0 });
    const toolMsg = (requests[1].messages as any[]).find((m) => m.role === "tool");
    expect(toolMsg.content).toContain("BAD_ARGUMENT");
  });

  it("injects a corrective hint on direct and 2-step oscillating repeated failures", async () => {
    const mcp = makeMcp((name) =>
      name === "mine"
        ? JSON.stringify({ ok: false, cost: 0, error: { code: "OUT_OF_REACH", message: "Too far." } })
        : defaultToolText(name, {}),
    );
    const { client, requests } = makeMockLocalClient([
      toolReply([{ id: "m1", name: "mine", arguments: '{"x":80,"y":9,"z":60}' }]),
      toolReply([{ id: "o1", name: "observe", arguments: '{"radius":2}' }]),
      toolReply([{ id: "m2", name: "mine", arguments: '{"x":80,"y":9,"z":60}' }]),
      textReply("Stopped after noticing the block is out of reach."),
    ]);

    const outcome = await runLocalModelTurn(makeOpts({ mcp, localModelsClient: client }));
    expect(outcome.reply).toBe("Stopped after noticing the block is out of reach.");
    const firstMine = (requests[1].messages as any[]).find((m) => m.tool_call_id === "m1");
    expect(JSON.parse(firstMine.content).error.hint).toBeUndefined();

    const secondMine = (requests[3].messages as any[]).find((m) => m.tool_call_id === "m2");
    expect(JSON.parse(secondMine.content).error.hint).toContain("repeated the exact same failed call");
  });

  it("enforces action budget and runs one forced summary without tools", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      toolReply([
        { id: "b1", name: "mine", arguments: '{"x":65,"y":9,"z":60}' },
        { id: "b2", name: "mine", arguments: '{"x":65,"y":10,"z":60}' },
      ]),
      textReply("Mined one log; budget finished."),
    ]);

    const outcome = await runLocalModelTurn(makeOpts({ mcp, localModelsClient: client, budget: 1 }));
    expect(outcome.actionsUsed).toBe(1);
    expect(outcome.reply).toBe("Mined one log; budget finished.");
    expect(mcp.calls).toHaveLength(1);
    expect(requests[1].tools).toBeUndefined();
    const toolMsgs = (requests[1].messages as any[]).filter((m) => m.role === "tool");
    expect(toolMsgs[1].content).toContain("BUDGET_EXHAUSTED");
  });

  it("enriches mid-turn observe and inventory tool results with VISIBLE TARGETS and craftable_now", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      toolReply([
        { id: "o1", name: "observe", arguments: '{"radius":4}' },
        { id: "i1", name: "inventory", arguments: "{}" },
      ]),
      textReply("Checked surroundings and inventory."),
    ]);

    const outcome = await runLocalModelTurn(makeOpts({ mcp, localModelsClient: client }));
    expect(outcome.error).toBeUndefined();

    const toolMsgs = (requests[1].messages as any[]).filter((m) => m.role === "tool");
    expect(toolMsgs[0].content).toContain("VISIBLE TARGETS: logs/trunks: (65,12,60)*");
    expect(JSON.parse(toolMsgs[1].content).data.craftable_now).toEqual([
      "planks (up to x2)",
      "stick (up to x1)",
    ]);
  });

  it("recovers from a single max_tokens truncation with a concise retry nudge", async () => {
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      textReply("<think>long reasoning trace cut off", "length"),
      textReply("Done after recovering from truncation."),
    ]);

    const outcome = await runLocalModelTurn(makeOpts({ mcp, localModelsClient: client }));
    expect(outcome.reply).toBe("Done after recovering from truncation.");
    expect(requests).toHaveLength(2);
    expect((requests[1].messages as any[]).at(-1).content).toContain("hit the token limit");
  });

  it("supports ask_robot teammate delegation with depth guard", async () => {
    const bolt = makeRobot({ id: "robot_2", name: "Bolt", color: "#4aa8ff", x: 62, z: 64 });
    const world = makeWorld({ robots: [makeRobot(), bolt] });
    const { client, requests } = makeMockLocalClient([
      toolReply([{ id: "a1", name: "ask_robot", arguments: '{"robot":"Bolt","message":"Mine a log"}' }]),
      toolReply([{ id: "b1", name: "mine", arguments: '{"x":62,"y":9,"z":63}' }]),
      textReply("Mined a log for you."),
      textReply("Bolt got the log."),
    ]);

    const steps: StepEvent[] = [];
    const outcome = await runLocalModelTurn(
      makeOpts({
        world,
        localModelsClient: client,
        mcpFactory: async () => makeMcp(),
        onStep: (s) => steps.push(s),
      }),
    );

    expect(outcome.reply).toBe("Bolt got the log.");
    expect(outcome.actionsUsed).toBe(2);
    expect((requests[0].tools as any[]).some((t) => t.function.name === "ask_robot")).toBe(true);
    expect((requests[1].tools as any[]).some((t) => t.function.name === "ask_robot")).toBe(false);
    expect(steps[0].chatLines).toEqual([{ robotId: "robot_1", to: "Bolt", text: "Mine a log" }]);
  });

  it("returns actionable messages for connection errors and missing local models", async () => {
    const mcp1 = makeMcp();
    const connClient: LocalModelsClient = {
      async createChatCompletion() {
        throw new LocalModelsConnectionError("ECONNREFUSED", "http://localhost:11434/v1");
      },
    };
    const r1 = await runLocalModelTurn(makeOpts({ mcp: mcp1, localModelsClient: connClient }));
    expect(r1.error).toBe("connection_error");
    expect(r1.reply).toContain("http://localhost:11434/v1");
    expect(r1.reply).toContain("BRAIN=fake");
    expect(mcp1.closeCalls).toBe(1);

    const mcp2 = makeMcp();
    const notFoundClient: LocalModelsClient = {
      async createChatCompletion() {
        throw new LocalModelsApiError(404, "model not found");
      },
    };
    const r2 = await runLocalModelTurn(makeOpts({ mcp: mcp2, localModelsClient: notFoundClient }));
    expect(r2.error).toBe("model_not_found");
    expect(r2.reply).toContain(DEFAULT_LOCAL_MODELS_MODEL);
    expect(r2.reply).toContain("LOCAL_MODELS_MODEL");
    expect(mcp2.closeCalls).toBe(1);
  });

  it("automatically falls back to <tool_call> prompt mode and preserves strict user/assistant alternation", async () => {
    clearPromptModeModelCache();
    const mcp = makeMcp();
    const { client, requests } = makeMockLocalClient([
      () => {
        throw new LocalModelsApiError(400, "registry.ollama.ai/library/gemma2:latest does not support tools");
      },
      textReply(
        '<tool_call>{"name":"say","arguments":{"text":"Hi"}}</tool_call>' +
          '<tool_call>{"name":"mine","arguments":{"x":65,"y":9,"z":60}}</tool_call>',
      ),
      textReply("Greeted Alex; budget finished."),
    ]);

    const outcome = await runLocalModelTurn(
      makeOpts({
        budget: 1,
        mcp,
        localModelsClient: client,
        config: makeConfig({
          model: "gemma2:latest",
          localModels: {
            baseUrl: DEFAULT_LOCAL_MODELS_BASE_URL,
            model: "gemma2:latest",
            apiKey: "",
            temperature: 0.2,
            maxTokens: DEFAULT_LOCAL_MODELS_MAX_TOKENS,
          },
        }),
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.reply).toBe("Greeted Alex; budget finished.");
    expect(outcome.actionsUsed).toBe(1);
    expect(requests[0].tools).toBeDefined();
    expect(requests[1].tools).toBeUndefined();
    expect((requests[1].messages as any[])[0].content).toContain("TOOL CALL FORMAT");

    const finalRoles = (requests[2].messages as any[]).map((m) => m.role);
    expect(finalRoles).toEqual(["system", "user", "assistant", "user"]);
    const lastContent = (requests[2].messages as any[])[3].content as string;
    expect(lastContent).toContain("TOOL RESULT [say]:");
    expect(lastContent).toContain("TOOL RESULT [mine]:");
    expect(lastContent).toContain("BUDGET_EXHAUSTED");
    expect(lastContent).toContain("Action budget reached.");
  });

  it("runTurn dispatches brain='local-models' to runLocalModelTurn", async () => {
    const mcp = makeMcp();
    const { client } = makeMockLocalClient([textReply("Local models ready.")]);
    const outcome = await runTurn(makeOpts({ mcp, localModelsClient: client, brain: "local-models" }));
    expect(outcome.reply).toBe("Local models ready.");
  });
});

// ---------------------------------------------------------------------------
// Config defaults & overrides
// ---------------------------------------------------------------------------

describe("loadConfig (local-models default)", () => {
  it("defaults to brain='local-models' with localhost Ollama endpoint without needing Claude keys", () => {
    const cfg = loadConfig({});
    expect(cfg.brain).toBe("local-models");
    expect(cfg.model).toBe(DEFAULT_LOCAL_MODELS_MODEL);
    expect(cfg.localModels).toEqual({
      baseUrl: DEFAULT_LOCAL_MODELS_BASE_URL,
      model: DEFAULT_LOCAL_MODELS_MODEL,
      apiKey: "",
      temperature: 0.2,
      maxTokens: DEFAULT_LOCAL_MODELS_MAX_TOKENS,
    });
  });

  it("honors LOCAL_MODELS_* / OLLAMA_* overrides and BRAIN=fake / BRAIN=claude", () => {
    const custom = loadConfig({
      LOCAL_MODELS_BASE_URL: "http://localhost:11434",
      LOCAL_MODELS_MODEL: "qwen3:14b",
      LOCAL_MODELS_TEMPERATURE: "0.15",
      LOCAL_MODELS_MAX_TOKENS: "12000",
      LOCAL_MODELS_TIMEOUT_MS: "90000",
      LOCAL_MODELS_NUM_CTX: "32768",
      LOCAL_MODELS_REASONING_EFFORT: "low",
    });
    expect(custom.brain).toBe("local-models");
    expect(custom.model).toBe("qwen3:14b");
    expect(custom.localModels).toEqual({
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3:14b",
      apiKey: "",
      temperature: 0.15,
      maxTokens: 12000,
      timeoutMs: 90000,
      numCtx: 32768,
      reasoningEffort: "low",
    });

    const ollamaAlias = loadConfig({
      BRAIN: "ollama",
      OLLAMA_HOST: "127.0.0.1:11434",
      OLLAMA_MODEL: "gemma4:26b",
    });
    expect(ollamaAlias.brain).toBe("local-models");
    expect(ollamaAlias.model).toBe("gemma4:26b");
    expect(ollamaAlias.localModels?.baseUrl).toBe("http://127.0.0.1:11434/v1");

    const fake = loadConfig({ BRAIN: "fake" });
    expect(fake.brain).toBe("fake");

    const claudeNoKey = loadConfig({ BRAIN: "claude", HOME: "/nonexistent-home-dir" });
    expect(claudeNoKey.brain).toBe("fake");
    expect(claudeNoKey.brainAutoFake).toBe(true);
  });
});
