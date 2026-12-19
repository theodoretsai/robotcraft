import { z } from "zod";
import { ASK_MESSAGE_MAX_LEN, ASK_ROBOT_BUDGET, OBSERVE_MAX_RADIUS, SAY_MAX_LEN } from "./constants.ts";

/**
 * The MCP tool surface. Schemas are authored once here and reused for:
 *  - MCP tool registration (name, description, JSON schema),
 *  - Claude tool definitions (strict: true requires additionalProperties:false + all fields required),
 *  - runtime argument validation in the sim/MCP handlers.
 *
 * All fields are required (no optional args) so the schemas are valid for strict tool use.
 */

export const TOOL_NAMES = [
  "observe",
  "inventory",
  "move_to",
  "mine",
  "place",
  "craft",
  "say",
  "ask_robot",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolDef {
  name: ToolName;
  cost: 0 | 1;
  description: string;
  schema: z.ZodType<Record<string, unknown>>;
  jsonSchema: Record<string, unknown>;
}

const observeSchema = z.object({
  radius: z
    .number()
    .int()
    .min(1)
    .max(OBSERVE_MAX_RADIUS)
    .describe("Square radius in columns around you to map, 1-4 (use 2 when unsure)."),
});

const inventorySchema = z.object({});

const moveToSchema = z.object({
  x: z.number().int().describe("Target column x coordinate (west-east, 0-127)."),
  z: z.number().int().describe("Target column z coordinate (north-south, 0-127)."),
});

const mineSchema = z.object({
  x: z.number().int().describe("Block cell x."),
  y: z.number().int().describe("Block cell y (height, 0 is bedrock at the bottom)."),
  z: z.number().int().describe("Block cell z."),
});

const placeSchema = z.object({
  x: z.number().int().describe("Target air cell x."),
  y: z.number().int().describe("Target air cell y."),
  z: z.number().int().describe("Target air cell z."),
  block: z
    .string()
    .describe("Block name to place from your inventory, e.g. planks, cobblestone, dirt, stone, sand, log."),
});

const craftSchema = z.object({
  recipe: z.string().describe("Recipe name: planks, stick, wood_pickaxe or stone_pickaxe."),
  count: z.number().int().min(1).max(8).describe("How many times to run the recipe, 1-8."),
});

const saySchema = z.object({
  text: z.string().min(1).max(SAY_MAX_LEN).describe("Message for the player and other robots (max 200 characters)."),
});

const askRobotSchema = z.object({
  robot: z.string().min(1).max(40).describe("Name or id of the teammate robot to ask, e.g. Bolt or robot_2."),
  message: z
    .string()
    .min(1)
    .max(ASK_MESSAGE_MAX_LEN)
    .describe("What you want that robot to do or answer (max 300 characters). Be specific."),
});

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  delete js.$schema;
  js.additionalProperties = false;
  if (!Array.isArray(js.required)) {
    const props = (js.properties ?? {}) as Record<string, unknown>;
    js.required = Object.keys(props);
  }
  return js;
}

const RAW: Array<{ name: ToolName; cost: 0 | 1; description: string; schema: z.ZodType<Record<string, unknown>> }> = [
  {
    name: "observe",
    cost: 0,
    description:
      "Look around. Free (no action cost). Returns your position, inventory, a top-down surface map of the columns within `radius` (the topmost block of each column with its height), nearby robots, and nearby players.",
    schema: observeSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "inventory",
    cost: 0,
    description: "Show your inventory, tool tier, position and facing. Free (no action cost).",
    schema: inventorySchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "move_to",
    cost: 1,
    description:
      "Walk toward column (x, z) up to 8 steps along the shortest path. Costs 1 action. You end standing on top of the highest solid block in that column. You can step up one block at a time and drop down any distance; other robots and the player block the path. If the target is farther than 8 steps you stop after 8 steps and report steps_left; call move_to again to continue.",
    schema: moveToSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "mine",
    cost: 1,
    description:
      "Break the block at cell (x, y, z). Must be within reach (4.5 blocks) and breakable with your current tool tier. Costs 1 action. Drops go straight into your inventory. Stone and coal ore need a wood pickaxe (tier 1); iron ore needs a stone pickaxe (tier 2); bedrock is unbreakable.",
    schema: mineSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "place",
    cost: 1,
    description:
      "Place a block from your inventory into the air cell (x, y, z). The cell must be within reach (4.5 blocks), face-adjacent to at least one existing block, and not inside a robot or the player. Costs 1 action and consumes one item.",
    schema: placeSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "craft",
    cost: 1,
    description:
      "Craft `count` batches of a recipe. Costs 1 action regardless of count. Recipes: planks (1 log -> 4 planks), stick (2 planks -> 4 sticks), wood_pickaxe (3 planks + 2 sticks -> wood pickaxe, tier 1), stone_pickaxe (3 cobblestone + 2 sticks -> stone pickaxe, tier 2).",
    schema: craftSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "say",
    cost: 1,
    description: "Send a short chat message (max 200 characters) to the player and other robots. Costs 1 action.",
    schema: saySchema as unknown as z.ZodType<Record<string, unknown>>,
  },
  {
    name: "ask_robot",
    cost: 1,
    description:
      `Ask a teammate robot to do something for you. Costs 1 action. The teammate runs its own full turn (up to ${ASK_ROBOT_BUDGET} actions) in the same world and returns its reply. Use it to split big jobs (e.g. have Bolt build the walls while you lay the foundation), or to ask a teammate what it sees. Use the teammate's name from the TEAMMATES line. A robot that was asked for help cannot ask other robots.`,
    schema: askRobotSchema as unknown as z.ZodType<Record<string, unknown>>,
  },
];

export const TOOL_DEFS: ToolDef[] = RAW.map((t) => ({
  ...t,
  jsonSchema: toJsonSchema(t.schema),
}));

export const TOOL_DEF_BY_NAME: Record<ToolName, ToolDef> = Object.fromEntries(
  TOOL_DEFS.map((t) => [t.name, t]),
) as Record<ToolName, ToolDef>;

/**
 * Validate raw arguments for a tool. Returns parsed args or an error string.
 */
export function parseToolArgs(
  name: ToolName,
  args: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const def = TOOL_DEF_BY_NAME[name];
  if (!def) return { ok: false, message: `Unknown tool: ${name}` };
  const res = def.schema.safeParse(args ?? {});
  if (!res.success) {
    const issue = res.error.issues[0];
    const path = issue && issue.path.length ? ` at '${issue.path.join(".")}'` : "";
    return { ok: false, message: `Invalid arguments${path}: ${issue?.message ?? "bad arguments"}` };
  }
  return { ok: true, args: res.data as Record<string, unknown> };
}
