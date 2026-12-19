/**
 * Low-level MCP server exposing the 7 RobotCraft tools, bound to a single robot.
 *
 * All game-rule failures are normal tool results (`{ok:false,cost:0,error}` serialized
 * as text) — handlers never throw for them. `observe` returns plain human-readable
 * text; every other tool returns compact JSON text of a shared `ToolResult`.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  TOOL_DEFS,
  TOOL_NAMES,
  makeError,
  makeOk,
  parseToolArgs,
  toolNameForTier,
  toolTier,
} from "shared";
import type { ToolName, ToolResult } from "shared";
import type { ActorRef, IWorldSim, WorldAction } from "../contracts.ts";

export const MCP_SERVER_INFO = { name: "robotcraft", version: "0.1.0" } as const;

function textContent(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function jsonContent(result: ToolResult) {
  return textContent(JSON.stringify(result));
}

function isKnownTool(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

/** Build the MCP server bound to `robotId`. Callers connect it to a transport. */
export function createRobotMcpServer(robotId: string, world: IWorldSim): Server {
  const actor: ActorRef = { kind: "robot", id: robotId };
  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.jsonSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      if (!isKnownTool(name)) {
        return jsonContent(
          makeError(
            "BAD_ARGUMENT",
            `Unknown tool "${name}". Available tools: ${TOOL_NAMES.join(", ")}.`,
          ),
        );
      }
      const parsed = parseToolArgs(name, rawArgs);
      if (!parsed.ok) {
        return jsonContent(makeError("BAD_ARGUMENT", parsed.message));
      }
      const args = parsed.args;

      if (name === "observe") {
        if (!world.getRobot(robotId)) {
          return jsonContent(makeError("BAD_ARGUMENT", `Unknown robot: ${robotId}.`));
        }
        const radius = args.radius as number;
        return textContent(world.observeText(robotId, radius));
      }

      if (name === "inventory") {
        const robot = world.getRobot(robotId);
        if (!robot) {
          return jsonContent(makeError("BAD_ARGUMENT", `Unknown robot: ${robotId}.`));
        }
        const tier = toolTier(robot.inventory);
        return jsonContent(
          makeOk(0, {
            items: { ...robot.inventory },
            tool_tier: tier,
            tool_name: toolNameForTier(tier),
            pos: [robot.x, robot.y, robot.z],
            facing: robot.facing,
          }),
        );
      }

      if (name === "ask_robot") {
        // Robot-to-robot messages are orchestrated by the robot runner (they start a
        // nested turn for the teammate); the world sim has no handler for them.
        return jsonContent(
          makeError("BAD_ARGUMENT", "ask_robot is handled by the robot brain, not by the game world."),
        );
      }

      let action: WorldAction;
      switch (name) {
        case "move_to":
          action = { type: "move_to", x: args.x as number, z: args.z as number };
          break;
        case "mine":
          action = { type: "mine", x: args.x as number, y: args.y as number, z: args.z as number };
          break;
        case "place":
          action = {
            type: "place",
            x: args.x as number,
            y: args.y as number,
            z: args.z as number,
            block: args.block as string,
          };
          break;
        case "craft":
          action = { type: "craft", recipe: args.recipe as string, count: args.count as number };
          break;
        case "say":
          action = { type: "say", text: args.text as string };
          break;
        default:
          return jsonContent(makeError("BAD_ARGUMENT", `Tool "${name}" is not a world action.`));
      }
      const applied = world.apply(actor, action);
      return jsonContent(applied.result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonContent(makeError("BAD_ARGUMENT", `Tool "${name}" failed: ${message}`));
    }
  });

  return server;
}
