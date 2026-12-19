import { describe, it, expect } from "vitest";
import {
  AIR,
  BEDROCK,
  DEFAULT_SEED,
  GRASS,
  LOG,
  PLANKS,
  STONE,
  TOOL_NAMES,
  type Delta,
  type Inventory,
  type RobotInfo,
  type ToolResult,
} from "shared";
import { WorldSim } from "../src/world/world.ts";
import { openInProcessMcp } from "../src/mcp/transport.ts";
import { runFakeTurn } from "../src/fake/scriptedBrain.ts";
import type { StepEvent } from "../src/contracts.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function countBlock(world: WorldSim, id: number): number {
  const save = world.serialize();
  let n = 0;
  for (let i = 0; i < save.blocks.length; i++) if (save.blocks[i] === id) n++;
  return n;
}

function parseJson(text: string): ToolResult {
  return JSON.parse(text) as ToolResult;
}

function countPaidActions(steps: StepEvent[]): number {
  return steps.reduce((n, s) => n + s.cost, 0);
}

/** A tiny 16x16x16 flat grass world with no trees (for the "no trees" path). */
function makeEmptyFlatWorld(): WorldSim {
  const size = { x: 16, y: 16, z: 16 };
  const blocks = new Uint8Array(size.x * size.y * size.z);
  const set = (x: number, y: number, z: number, id: number): void => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return;
    blocks[x + size.x * (z + size.z * y)] = id;
  };
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      set(x, 0, z, BEDROCK);
      set(x, 1, z, STONE);
      set(x, 2, z, STONE);
      set(x, 3, z, STONE);
      set(x, 4, z, GRASS);
    }
  }
  const robots: RobotInfo[] = [
    { id: "robot_1", name: "Rusty", color: "#ff8c42", x: 8, y: 5, z: 8, facing: "west", inventory: {} },
    { id: "robot_2", name: "Bolt", color: "#4aa8ff", x: 10, y: 5, z: 8, facing: "west", inventory: {} },
  ];
  return WorldSim.fromSave({
    seed: 0,
    size,
    rev: 0,
    blocks,
    robots,
    player: { name: "Alex", x: 7.5, y: 5, z: 8.5, yaw: 0, pitch: 0, inventory: {} },
  });
}

function makeTinyMcpWorld(inventory: Inventory): WorldSim {
  const size = { x: 16, y: 16, z: 16 };
  const blocks = new Uint8Array(size.x * size.y * size.z);
  const set = (x: number, y: number, z: number, id: number): void => {
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) return;
    blocks[x + size.x * (z + size.z * y)] = id;
  };
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      set(x, 0, z, BEDROCK);
      set(x, 1, z, STONE);
      set(x, 2, z, STONE);
      set(x, 3, z, STONE);
      set(x, 4, z, GRASS);
    }
  }
  return WorldSim.fromSave({
    seed: 0,
    size,
    rev: 0,
    blocks,
    robots: [{ id: "robot_1", name: "Rusty", color: "#ff8c42", x: 8, y: 5, z: 8, facing: "east", inventory }],
    player: { name: "Alex", x: 1.5, y: 5, z: 1.5, yaw: 0, pitch: 0, inventory: {} },
  });
}

// ---------------------------------------------------------------------------
// In-process MCP surface
// ---------------------------------------------------------------------------

describe("in-process MCP server surface", () => {
  it("lists the 8 tools with descriptions and strict JSON schemas", async () => {
    const world = makeTinyMcpWorld({ planks: 3 });
    const mcp = await openInProcessMcp("robot_1", world);
    try {
      const tools = await mcp.listTools();
      expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
      expect(tools.map((t) => t.name)).toEqual([
        "observe",
        "inventory",
        "move_to",
        "mine",
        "place",
        "craft",
        "say",
        "ask_robot",
      ]);
      for (const t of tools) {
        expect(typeof t.description).toBe("string");
        expect(t.description.length).toBeGreaterThan(0);
        expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
        expect(typeof t.inputSchema.properties).toBe("object");
        expect(Array.isArray(t.inputSchema.required)).toBe(true);
      }
    } finally {
      await mcp.close();
    }
  });

  it("returns plain text for observe and JSON ToolResults for the other tools", async () => {
    const world = makeTinyMcpWorld({ wood_pickaxe: 1, planks: 3 });
    const mcp = await openInProcessMcp("robot_1", world);
    try {
      const robot = world.getRobot("robot_1")!;

      // observe: plain human-readable text (not JSON).
      const obs = await mcp.callTool("observe", { radius: 2 });
      expect(obs.text).toBe(world.observeText("robot_1", 2));
      expect(obs.text.startsWith("SELF robot_1 @ (8, 5, 8) facing east(+x)")).toBe(true);
      expect(() => JSON.parse(obs.text)).toThrow();

      // inventory: free JSON result with tool tier/name, pos and facing.
      const invRes = parseJson((await mcp.callTool("inventory", {})).text);
      expect(invRes).toEqual({
        ok: true,
        cost: 0,
        data: {
          items: { wood_pickaxe: 1, planks: 3 },
          tool_tier: 1,
          tool_name: "wood_pickaxe",
          pos: [robot.x, robot.y, robot.z],
          facing: "east",
        },
      });

      // move_to to the current column: free no-op JSON result.
      const noop = parseJson((await mcp.callTool("move_to", { x: robot.x, z: robot.z })).text);
      expect(noop).toEqual({
        ok: true,
        cost: 0,
        data: { path: [], moved_to: [robot.x, robot.y, robot.z], arrived: true, steps_left: 0 },
      });
      expect(world.rev).toBe(0);

      // mine: rule failure is a normal JSON error result, never a throw.
      const farMine = parseJson((await mcp.callTool("mine", { x: 0, y: 0, z: 0 })).text);
      expect(farMine).toMatchObject({ ok: false, cost: 0, error: { code: "OUT_OF_REACH" } });

      // place with an unplaceable block: BAD_ARGUMENT JSON error.
      const badPlace = parseJson(
        (await mcp.callTool("place", { x: 9, y: 5, z: 8, block: "wood_pickaxe" })).text,
      );
      expect(badPlace).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });

      // say: successful JSON result, costs 1, no deltas.
      const sayRes = parseJson((await mcp.callTool("say", { text: "  hi there  " })).text);
      expect(sayRes).toEqual({ ok: true, cost: 1, data: { sent: true } });
      expect(world.rev).toBe(1);
      expect(world.drainDeltas()).toEqual([]);
    } finally {
      await mcp.close();
    }
  });

  it("validates arguments and rejects unknown tools with error JSON text", async () => {
    const world = makeTinyMcpWorld({});
    const mcp = await openInProcessMcp("robot_1", world);
    try {
      const unknown = parseJson((await mcp.callTool("teleport", { x: 1 })).text);
      expect(unknown).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });
      expect(!unknown.ok && unknown.error.message).toContain("Unknown tool");

      const missing = parseJson((await mcp.callTool("mine", { x: 1 })).text);
      expect(missing).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });
      expect(!missing.ok && missing.error.message).toContain("Invalid arguments");

      const badRadius = parseJson((await mcp.callTool("observe", { radius: 9 })).text);
      expect(badRadius).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });

      const badCount = parseJson((await mcp.callTool("craft", { recipe: "planks", count: 9 })).text);
      expect(badCount).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });

      const missingText = parseJson((await mcp.callTool("say", {})).text);
      expect(missingText).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });

      const tooLong = parseJson((await mcp.callTool("say", { text: "x".repeat(201) })).text);
      expect(tooLong).toMatchObject({ ok: false, cost: 0, error: { code: "BAD_ARGUMENT" } });

      expect(world.rev).toBe(0);
      expect(world.drainDeltas()).toEqual([]);
    } finally {
      await mcp.close();
      await mcp.close(); // closing twice is safe
    }
  });
});

// ---------------------------------------------------------------------------
// runFakeTurn
// ---------------------------------------------------------------------------

describe("runFakeTurn", () => {
  it("executes the full wood-gathering plan through the real in-process MCP client", async () => {
    const world = WorldSim.createNew(DEFAULT_SEED);
    const logsBefore = countBlock(world, LOG);
    const steps: StepEvent[] = [];
    const outcome = await runFakeTurn({
      world,
      robotId: "robot_1",
      prompt: "Gather wood and place two planks.",
      budget: 12,
      onStep: (s) => steps.push(s),
    });

    expect(outcome.reply).toBe("Walked to the tree, mined 3 logs, crafted planks and placed 2 planks.");
    // 2 move_to calls (the path is 13 steps) + 3 mines + 1 craft + 2 places.
    expect(outcome.actionsUsed).toBe(8);
    expect(outcome.actionsUsed).toBeLessThanOrEqual(12);
    expect(outcome.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    expect(outcome.error).toBeUndefined();

    // First step is the free observe.
    expect(steps[0]).toEqual({
      tool: "observe",
      args: { radius: 2 },
      ok: true,
      cost: 0,
      summary: "observed surroundings",
    });

    // Move step(s): successful move_to calls (the 13-step path takes two calls of <= 8 steps).
    const moveSteps = steps.filter((s) => s.tool === "move_to");
    expect(moveSteps).toHaveLength(2);
    expect(moveSteps.every((s) => s.ok && s.cost === 1 && /^moved to \(\d+,\d+,\d+\)/.test(s.summary))).toBe(true);
    expect(moveSteps[0].summary).toContain("steps left");

    // Mines: 3 successful logs.
    const mineSteps = steps.filter((s) => s.tool === "mine");
    expect(mineSteps).toHaveLength(3);
    for (const s of mineSteps) {
      expect(s.ok).toBe(true);
      expect(s.cost).toBe(1);
      expect(s.summary).toMatch(/^mined log at \(\d+,\d+,\d+\)$/);
    }

    // Craft: planks x1.
    const craftSteps = steps.filter((s) => s.tool === "craft");
    expect(craftSteps).toEqual([
      {
        tool: "craft",
        args: { recipe: "planks", count: 1 },
        ok: true,
        cost: 1,
        summary: "crafted planks x1",
      },
    ]);

    // Place: two planks on neighbor columns' standing cells.
    const placeSteps = steps.filter((s) => s.tool === "place");
    expect(placeSteps).toHaveLength(2);
    const robot = world.getRobot("robot_1")!;
    for (const s of placeSteps) {
      expect(s.ok).toBe(true);
      expect(s.cost).toBe(1);
      expect(s.args.block).toBe("planks");
      expect(s.summary).toMatch(/^placed planks at \(\d+,\d+,\d+\)$/);
      const x = s.args.x as number;
      const z = s.args.z as number;
      expect(Math.abs(x - robot.x) + Math.abs(z - robot.z)).toBe(1);
    }

    // Accounting matches the emitted steps.
    expect(countPaidActions(steps)).toBe(outcome.actionsUsed);
    expect(world.rev).toBe(outcome.actionsUsed); // every paid action succeeded

    // World state: 3 logs removed, planks placed, robot inventory holds the rest.
    expect(countBlock(world, LOG)).toBe(logsBefore - 3);
    expect(countBlock(world, PLANKS)).toBe(2);
    expect(world.getRobot("robot_1")?.inventory).toEqual({ log: 2, planks: 2 });

    // The robot mined from a 4-neighbor column of the trunk log column (under the canopy,
    // at ground level), not from on top of the leaves.
    const firstMined = mineSteps[0].args as { x: number; y: number; z: number };
    expect(Math.abs(robot.x - firstMined.x) + Math.abs(robot.z - firstMined.z)).toBe(1);
    expect(robot.y).toBeLessThan(firstMined.y + 2); // standing at/below the logs, not on the canopy roof

    // Deltas: produced by the MCP-driven apply calls and drained once.
    const deltas = world.drainDeltas();
    expect(deltas.length).toBeGreaterThan(0);
    const blockDeltas = deltas.filter((d): d is Extract<Delta, { kind: "block" }> => d.kind === "block");
    const inventoryDeltas = deltas.filter((d): d is Extract<Delta, { kind: "inventory" }> => d.kind === "inventory");
    const robotDeltas = deltas.filter((d): d is Extract<Delta, { kind: "robot" }> => d.kind === "robot");

    expect(blockDeltas.filter((d) => d.id === AIR)).toHaveLength(3); // mined logs became air
    expect(blockDeltas.filter((d) => d.id === PLANKS)).toHaveLength(2); // placed planks
    expect(inventoryDeltas).toHaveLength(3 + 1 + 2); // mines + craft + places
    expect(inventoryDeltas.every((d) => d.actor === "robot_1")).toBe(true);
    expect(inventoryDeltas[inventoryDeltas.length - 1].items).toEqual({ log: 2, planks: 2 });
    expect(robotDeltas.length).toBe(moveSteps.length);
    expect(robotDeltas.every((d) => d.id === "robot_1")).toBe(true);
    expect(robotDeltas[0].path).toBeDefined();
    expect((robotDeltas[0].path ?? []).length).toBeGreaterThan(0);
    expect(world.drainDeltas()).toEqual([]);
  });

  it(
    "completes the full demo plan for seeds 1337 and 42 with robots 1-3 (4-neighbor approach)",
    async () => {
      for (const seed of [1337, 42]) {
        for (const robotId of ["robot_1", "robot_2", "robot_3"]) {
          const world = WorldSim.createNew(seed);
          const logsBefore = countBlock(world, LOG);
          const steps: StepEvent[] = [];
          const outcome = await runFakeTurn({
            world,
            robotId,
            prompt: "wood",
            budget: 12,
            onStep: (s) => steps.push(s),
          });
          expect(outcome.reply).toBe("Walked to the tree, mined 3 logs, crafted planks and placed 2 planks.");
          expect(outcome.actionsUsed).toBeLessThanOrEqual(12);
          expect(outcome.actionsUsed).toBe(countPaidActions(steps));
          expect(world.rev).toBe(outcome.actionsUsed);

          const moveSteps = steps.filter((s) => s.tool === "move_to");
          expect(moveSteps.length).toBeGreaterThanOrEqual(1);
          expect(moveSteps.length).toBeLessThanOrEqual(4);
          expect(moveSteps.every((s) => s.ok)).toBe(true);

          const mineSteps = steps.filter((s) => s.tool === "mine");
          expect(mineSteps).toHaveLength(3);
          expect(mineSteps.every((s) => s.ok && s.summary.startsWith("mined log at ("))).toBe(true);
          expect(steps.filter((s) => s.tool === "craft" && s.ok)).toHaveLength(1);
          expect(steps.filter((s) => s.tool === "place" && s.ok)).toHaveLength(2);

          expect(countBlock(world, LOG)).toBe(logsBefore - 3);
          const robot = world.getRobot(robotId)!;
          expect(robot.inventory).toEqual({ log: 2, planks: 2 });
          // The approach column is a 4-neighbor of the trunk log column, at ground level.
          const mined = mineSteps[0].args as { x: number; y: number; z: number };
          expect(Math.abs(robot.x - mined.x) + Math.abs(robot.z - mined.z)).toBe(1);
          expect(robot.y).toBeLessThan(25); // on the ground, not on the canopy roof (~y=24-26)

          const deltas = world.drainDeltas();
          expect(deltas.length).toBeGreaterThan(0);
          expect(deltas.some((d) => d.kind === "block")).toBe(true);
          expect(deltas.some((d) => d.kind === "robot")).toBe(true);
          expect(deltas.some((d) => d.kind === "inventory" && d.actor === robotId)).toBe(true);
          expect(world.drainDeltas()).toEqual([]);
        }
      }
    },
    30_000,
  );

  it("is deterministic: same seed produces the same steps, reply and final world", async () => {
    const w1 = WorldSim.createNew(DEFAULT_SEED);
    const w2 = WorldSim.createNew(DEFAULT_SEED);
    const steps1: StepEvent[] = [];
    const steps2: StepEvent[] = [];
    const o1 = await runFakeTurn({
      world: w1,
      robotId: "robot_1",
      prompt: "same prompt",
      budget: 12,
      onStep: (s) => steps1.push(s),
    });
    const o2 = await runFakeTurn({
      world: w2,
      robotId: "robot_1",
      prompt: "same prompt",
      budget: 12,
      onStep: (s) => steps2.push(s),
    });
    expect(steps1).toEqual(steps2);
    expect(o1).toEqual(o2);
    expect(Buffer.compare(Buffer.from(w1.serialize().blocks), Buffer.from(w2.serialize().blocks))).toBe(0);
    expect(w1.getRobot("robot_1")).toEqual(w2.getRobot("robot_1"));
  });

  it("never spends more than the budget and stops cleanly at any budget", async () => {
    for (const budget of [0, 1, 2, 4, 12]) {
      const world = WorldSim.createNew(DEFAULT_SEED);
      const logsBefore = countBlock(world, LOG);
      const steps: StepEvent[] = [];
      const outcome = await runFakeTurn({
        world,
        robotId: "robot_1",
        prompt: "wood",
        budget,
        onStep: (s) => steps.push(s),
      });
      expect(outcome.actionsUsed).toBeLessThanOrEqual(budget);
      expect(outcome.actionsUsed).toBe(countPaidActions(steps));
      expect(outcome.reply.length).toBeGreaterThan(0);
      expect(outcome.reply).not.toBe("No trees found.");
      expect(steps[0].tool).toBe("observe");
      let used = 0;
      for (const s of steps) {
        used += s.cost;
        expect(used).toBeLessThanOrEqual(budget);
      }
      const minedSteps = steps.filter((s) => s.tool === "mine" && s.ok).length;
      expect(countBlock(world, LOG)).toBe(logsBefore - minedSteps);
      // Paid actions only ever come after an observe step.
      expect(world.rev).toBe(outcome.actionsUsed);
    }
  });

  it("replies 'No trees found.' when the world has no logs", async () => {
    const world = makeEmptyFlatWorld();
    const steps: StepEvent[] = [];
    const outcome = await runFakeTurn({
      world,
      robotId: "robot_1",
      prompt: "find wood",
      budget: 12,
      onStep: (s) => steps.push(s),
    });
    expect(outcome.reply).toBe("No trees found.");
    expect(outcome.actionsUsed).toBe(0);
    expect(outcome.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    expect(steps).toEqual([
      { tool: "observe", args: { radius: 2 }, ok: true, cost: 0, summary: "observed surroundings" },
    ]);
    expect(world.rev).toBe(0);
    expect(world.drainDeltas()).toEqual([]);
  });

  it("respects an AbortSignal before starting and between steps", async () => {
    const world = WorldSim.createNew(DEFAULT_SEED);

    // Aborted before the turn starts: no tool calls at all.
    const pre = new AbortController();
    pre.abort();
    const preSteps: StepEvent[] = [];
    const preOutcome = await runFakeTurn({
      world,
      robotId: "robot_1",
      prompt: "wood",
      budget: 12,
      onStep: (s) => preSteps.push(s),
      signal: pre.signal,
    });
    expect(preSteps).toEqual([]);
    expect(preOutcome.actionsUsed).toBe(0);
    expect(preOutcome.reply.length).toBeGreaterThan(0);
    expect(world.rev).toBe(0);

    // Aborted from onStep right after observe: nothing else runs.
    const during = new AbortController();
    const duringSteps: StepEvent[] = [];
    const duringOutcome = await runFakeTurn({
      world,
      robotId: "robot_1",
      prompt: "wood",
      budget: 12,
      signal: during.signal,
      onStep: (s) => {
        duringSteps.push(s);
        if (s.tool === "observe") during.abort();
      },
    });
    expect(duringSteps.map((s) => s.tool)).toEqual(["observe"]);
    expect(duringOutcome.actionsUsed).toBe(0);
    expect(duringOutcome.reply.length).toBeGreaterThan(0);
    expect(world.rev).toBe(0);
    expect(world.drainDeltas()).toEqual([]);
  });

  it("throws for an unknown robot id", async () => {
    const world = makeEmptyFlatWorld();
    await expect(
      runFakeTurn({ world, robotId: "ghost", prompt: "x", budget: 5 }),
    ).rejects.toThrow(/Unknown robot/);
  });
});
