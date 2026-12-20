import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { ACTIONS_PER_TURN, DEFAULT_SEED, MOVE_MAX_STEPS } from "shared";
import type { Config } from "../src/contracts.ts";
import { Store } from "../src/db/store.ts";
import { WorldSim } from "../src/world/world.ts";
import { Scheduler } from "../src/game/scheduler.ts";
import { createDashboardHttpHandler } from "../src/game/gateway.ts";
import { TraceBus } from "../src/agent/tracer.ts";
import { callClaude } from "../src/agent/claude.ts";
import { runClaudeTurn, runTurn } from "../src/agent/runner.ts";
import { formatEventLine, parseCliArgs } from "../../scripts/agent-logs.ts";

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    model: "claude-opus-5-5",
    effort: "medium",
    actionsPerTurn: ACTIONS_PER_TURN,
    moveMaxSteps: MOVE_MAX_STEPS,
    maxRobots: 3,
    dailyTurnCap: 200,
    brain: "fake",
    dbPath: ":memory:",
    seed: DEFAULT_SEED,
    saveIntervalMs: 60_000,
    ...overrides,
  };
}

describe("TraceBus persistence, JSONL export & hydration", () => {
  it("persists traces to SQLite + JSONL, hydrates chronologically, and clears cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "robotcraft-trace-"));
    const jsonlPath = path.join(tmpDir, "nested", "traces.jsonl");
    const store = new Store(":memory:");

    try {
      const bus = new TraceBus({ store, jsonlPath });
      bus.emit("t1", "turn_start", {
        robotId: "robot_1",
        robotName: "Rusty",
        robotColor: "#ff8c42",
        prompt: "Chop a tree",
        brain: "claude",
        model: "claude-opus-5-5",
      });
      bus.emit("t1", "llm_round", {
        round: 1,
        thinking: "I should look around first.",
        text: "",
        toolCalls: [{ id: "tc1", name: "observe", args: { radius: 2 } }],
        usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20 },
      });
      bus.emit("t1", "turn_end", {
        reply: "Done!",
        actionsUsed: 2,
        usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20 },
      });

      // Second turn left running to verify restart-interruption marking
      bus.emit("t2", "turn_start", {
        robotId: "robot_2",
        robotName: "Bolt",
        robotColor: "not-a-color",
        prompt: "Build a bridge",
        brain: "claude",
        model: "claude-opus-5-5",
      });

      // JSONL file contains all 4 events as valid NDJSON
      const rawLines = fs.readFileSync(jsonlPath, "utf8").trim().split("\n");
      expect(rawLines).toHaveLength(4);
      expect(JSON.parse(rawLines[1]).data.thinking).toBe("I should look around first.");

      // Export JSONL with robot filter
      const rustyExport = bus.exportJsonl({ robot: "Rusty" }).trim().split("\n");
      expect(rustyExport).toHaveLength(3);

      // Re-hydrate in a fresh TraceBus
      const bus2 = new TraceBus({ store, jsonlPath });
      const turns = bus2.listTurns();
      expect(turns).toHaveLength(2);
      expect(turns[0].turnId).toBe("t2");
      expect(turns[0].status).toBe("error");
      expect(turns[0].error).toContain("interrupted");
      expect(turns[0].robotColor).toBe("#ff8c42"); // invalid color sanitized
      expect(turns[1].turnId).toBe("t1");
      expect(turns[1].status).toBe("done");

      // Clear wipes memory, SQLite, and JSONL file
      bus2.clear();
      expect(bus2.listTurns()).toHaveLength(0);
      expect(fs.readFileSync(jsonlPath, "utf8")).toBe("");
      const bus3 = new TraceBus({ store });
      expect(bus3.listTurns()).toHaveLength(0);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Claude thinking extraction & nested ask_robot tracing", () => {
  it("extracts thinking and redacted_thinking blocks from Claude responses", async () => {
    const fakeClient = {
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => ({
              content: [
                { type: "thinking", thinking: "Step 1: check surroundings." },
                { type: "redacted_thinking", data: "opaque" },
                { type: "text", text: "All done!" },
              ],
              stop_reason: "end_turn",
              usage: { input_tokens: 50, output_tokens: 12, cache_read_input_tokens: 10 },
            }),
          }),
        },
      },
    };
    const res = await callClaude({
      client: fakeClient,
      model: "claude-opus-5-5",
      effort: "medium",
      system: "sys",
      tools: [],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.text).toBe("All done!");
    expect(res.thinking).toContain("Step 1: check surroundings.");
    expect(res.thinking).toContain("[redacted thinking]");
  });

  it("traces Claude LLM rounds, observations, and nested ask_robot under the parent turnId", async () => {
    const world = WorldSim.createNew(DEFAULT_SEED);
    const store = new Store(":memory:");
    const tracer = new TraceBus({ store });

    let callNum = 0;
    const fakeClient = {
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              callNum++;
              if (callNum === 1) {
                return {
                  content: [
                    { type: "thinking", thinking: "Let me observe and ask Bolt to check." },
                    { type: "tool_use", id: "tu1", name: "observe", input: { radius: 2 } },
                    { type: "tool_use", id: "tu2", name: "ask_robot", input: { robot: "Bolt", message: "What do you see?" } },
                  ],
                  stop_reason: "tool_use",
                  usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0 },
                };
              }
              if (callNum === 2) {
                // Nested Bolt turn
                return {
                  content: [
                    { type: "thinking", thinking: "I am Bolt helping Rusty." },
                    { type: "text", text: "I see trees nearby!" },
                  ],
                  stop_reason: "end_turn",
                  usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 0 },
                };
              }
              return {
                content: [{ type: "text", text: "Bolt spotted trees nearby." }],
                stop_reason: "end_turn",
                usage: { input_tokens: 90, output_tokens: 15, cache_read_input_tokens: 0 },
              };
            },
          }),
        },
      },
    };

    const outcome = await runClaudeTurn({
      world,
      robotId: "robot_1",
      prompt: "Check with Bolt",
      turnId: "parent_turn_1",
      rootTurnId: "parent_turn_1",
      budget: 20,
      brain: "claude",
      recentEvents: [],
      turnNumber: 1,
      config: makeConfig({ brain: "claude" }),
      claudeClient: fakeClient,
      tracer,
      paceScale: 0,
    });

    expect(outcome.error).toBeUndefined();
    const trace = tracer.getTurn("parent_turn_1");
    expect(trace).not.toBeNull();
    const rounds = trace!.events.filter((e) => e.kind === "llm_round");
    expect(rounds).toHaveLength(3);
    expect(rounds[0].data.thinking).toContain("ask Bolt");
    expect(rounds[1].data.depth).toBe(1);
    expect(rounds[1].data.robotName).toBe("Bolt");
    const obs = trace!.events.filter((e) => e.kind === "observation");
    expect(obs).toHaveLength(1);
    expect(String(obs[0].data.output)).toContain("SURFACE");
    store.close();
  });
});

interface MockRes {
  status: number;
  headers: Record<string, string>;
  chunks: string[];
  writableEnded: boolean;
  destroyed: boolean;
  emitter: EventEmitter;
  asHttp: http.ServerResponse;
}

function makeMockReq(method: string, url: string): { req: http.IncomingMessage; emitter: EventEmitter } {
  const emitter = new EventEmitter();
  const req = Object.assign(emitter, { method, url, headers: {} }) as unknown as http.IncomingMessage;
  return { req, emitter };
}

function makeMockRes(): MockRes {
  const emitter = new EventEmitter();
  const state: MockRes = {
    status: 0,
    headers: {},
    chunks: [],
    writableEnded: false,
    destroyed: false,
    emitter,
    asHttp: null as unknown as http.ServerResponse,
  };
  state.asHttp = Object.assign(emitter, {
    get writableEnded() {
      return state.writableEnded;
    },
    get destroyed() {
      return state.destroyed;
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      state.status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) state.headers[k.toLowerCase()] = String(v);
      }
      return state.asHttp;
    },
    write(chunk: string) {
      state.chunks.push(String(chunk));
      return true;
    },
    end(chunk?: string) {
      if (chunk !== undefined) state.chunks.push(String(chunk));
      state.writableEnded = true;
      return state.asHttp;
    },
  }) as unknown as http.ServerResponse;
  return state;
}

describe("Gateway Chrome Dashboard & HTTP/SSE trace API", () => {
  it("serves /dashboard, /api/traces, /api/traces/export.jsonl, SSE stream, and error codes", async () => {
    const world = WorldSim.createNew(DEFAULT_SEED);
    const store = new Store(":memory:");
    const tracer = new TraceBus({ store });
    const config = makeConfig({ port: 0, brain: "fake" });
    const sseClients = new Set<http.ServerResponse>();
    const handler = createDashboardHttpHandler({ config, tracer, sseClients });

    const callHttp = (method: string, url: string): MockRes => {
      const { req } = makeMockReq(method, url);
      const res = makeMockRes();
      handler(req, res.asHttp);
      return res;
    };

    const scheduler = new Scheduler({
      world,
      store,
      send: () => {},
      runTurn: (opts) => runTurn({ ...opts, paceScale: 0 }),
      config,
      tracer,
    });

    try {
      // 1. Dashboard HTML
      const dashRes = callHttp("GET", "/dashboard");
      expect(dashRes.status).toBe(200);
      expect(dashRes.headers["content-type"]).toContain("text/html");
      expect(dashRes.chunks.join("")).toContain("RobotCraft · Agent Logger");

      // 2. CORS preflight + error handling (malformed percent-encoding & 404)
      expect(callHttp("OPTIONS", "/api/traces/clear").status).toBe(204);
      expect(callHttp("GET", "/api/traces/%E0%A4%A").status).toBe(400);
      expect(callHttp("GET", "/api/traces/does-not-exist").status).toBe(404);

      // 3. Connect SSE stream, run a real scripted turn through Scheduler, and verify live streaming
      const sseReq = makeMockReq("GET", "/api/traces/stream");
      const sseRes = makeMockRes();
      handler(sseReq.req, sseRes.asHttp);
      expect(sseRes.status).toBe(200);
      expect(sseClients.size).toBe(1);

      const enq = scheduler.enqueue("robot_1", "Demo harvest", "player");
      expect(enq.ok).toBe(true);
      const turnId = enq.ok ? enq.item.turnId : "";

      // Wait for Scheduler turn to settle
      const deadline = Date.now() + 5000;
      while (scheduler.getActive() !== null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const streamedKinds = sseRes.chunks
        .filter((c) => c.startsWith("data:"))
        .map((c) => JSON.parse(c.slice(5).trim()))
        .filter((p) => p.type === "event")
        .map((p) => p.event.kind);

      expect(streamedKinds).toContain("turn_start");
      expect(streamedKinds).toContain("atomic_step");
      expect(streamedKinds).toContain("turn_end");

      // 4. Verify REST JSON & NDJSON endpoints
      const listJson = JSON.parse(callHttp("GET", "/api/traces").chunks.join("")) as {
        turns: Array<{ turnId: string; status: string }>;
      };
      expect(listJson.turns.some((t) => t.turnId === turnId && t.status === "done")).toBe(true);

      const detailJson = JSON.parse(
        callHttp("GET", `/api/traces/${encodeURIComponent(turnId)}`).chunks.join(""),
      ) as { summary: { turnId: string }; events: unknown[] };
      expect(detailJson.summary.turnId).toBe(turnId);
      expect(detailJson.events.length).toBeGreaterThan(2);

      const ndjson = callHttp("GET", `/api/traces/export.jsonl?turn=${encodeURIComponent(turnId)}`).chunks.join("");
      const parsedLines = ndjson.trim().split("\n").map((l) => JSON.parse(l));
      expect(parsedLines.length).toBe(detailJson.events.length);

      // 5. Clear endpoint broadcasts cleared event and resets traces
      const clr = callHttp("POST", "/api/traces/clear");
      expect(clr.status).toBe(200);
      expect(sseRes.chunks.some((c) => c.includes('"type":"cleared"'))).toBe(true);
      const afterClr = JSON.parse(callHttp("GET", "/api/traces").chunks.join("")) as { turns: unknown[] };
      expect(afterClr.turns).toHaveLength(0);

      // Closing SSE client cleans up subscription & set
      sseReq.emitter.emit("close");
      expect(sseClients.size).toBe(0);
    } finally {
      await scheduler.stop();
      store.close();
    }
  });
});

describe("Coding-agent CLI helper (scripts/agent-logs.ts)", () => {
  it("parses flags and formats trace events cleanly for terminal/agent consumption", () => {
    const opts = parseCliArgs(["--last", "10", "--robot", "Rusty", "--thoughts", "--tail", "--max-events", "5", "--jsonl"]);
    expect(opts).toMatchObject({
      last: 10,
      robot: "Rusty",
      thoughtsOnly: true,
      tail: true,
      maxEvents: 5,
      jsonl: true,
    });
    expect(() => parseCliArgs(["--last", "0"])).toThrow();
    expect(() => parseCliArgs(["--bogus"])).toThrow();

    const line = formatEventLine({
      id: 1,
      turnId: "t1",
      ts: Date.UTC(2026, 0, 1, 12, 0, 0),
      kind: "llm_round",
      data: {
        round: 1,
        robotName: "Rusty",
        durationMs: 420,
        stopReason: "tool_use",
        thinking: "Checking nearby trees.",
        toolCalls: [{ name: "observe", args: { radius: 2 } }],
      },
    });
    expect(line).toContain("LLM #1");
    expect(line).toContain("THINK: Checking nearby trees.");
    expect(line).toContain("observe");
  });
});
