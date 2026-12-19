/**
 * Compact, high-clarity skillset and tactical context builder for local
 * open-weight models (`BRAIN=local-models` over Ollama or any OpenAI-compatible
 * local runtime).
 *
 * Compared to the verbose Claude system prompt, this prompt is ~57% shorter
 * while giving explicit coordinate conventions, grouped block/tier tables,
 * step-by-step micro-playbooks, and a deterministic error-recovery table.
 * The per-turn user message also pre-computes craftable recipes and visible
 * resource coordinates from the ASCII surface grid so smaller/local models do
 * not suffer from table misalignment or inventory arithmetic mistakes.
 */
import {
  AIR,
  ASK_MESSAGE_MAX_LEN,
  ASK_ROBOT_BUDGET,
  BLOCKS,
  ITEMS,
  MAX_ASKS_PER_TURN,
  MAX_TEAMMATE_ACTIONS_PER_TURN,
  MOVE_MAX_STEPS,
  RECIPES,
  ROBOT_REACH,
  SAY_MAX_LEN,
  WORLD_SIZE,
  describeRecipe,
  isPlaceableItem,
  toolTier,
  toolTierLabel,
} from "shared";
import type { BlockDef, Inventory, RobotInfo } from "shared";
import type { FirstUserMessageOptions } from "./prompt.ts";

function formatCompactBlock(b: BlockDef): string {
  const drop =
    b.drops.length === 0
      ? "->none"
      : b.drops.length === 1 && b.drops[0].item === b.name && b.drops[0].count === 1
        ? ""
        : `->${b.drops.map((d) => (d.count === 1 ? d.item : `${d.item}x${d.count}`)).join("+")}`;
  return `${b.name}(${b.letter}${drop})`;
}

/**
 * Static, concise system prompt + skillset for local open-weight models.
 * Generated dynamically from the shared block/recipe registries so it cannot
 * drift from simulation rules.
 */
export function buildLocalSystemPrompt(
  size: { x: number; y: number; z: number } = { x: WORLD_SIZE.x, y: WORLD_SIZE.y, z: WORLD_SIZE.z },
): string {
  const solid = BLOCKS.filter((b) => b.id !== AIR);
  const tier0 = solid.filter((b) => b.minTier === 0).map(formatCompactBlock).join(", ");
  const tier1 = solid.filter((b) => b.minTier === 1).map(formatCompactBlock).join(", ");
  const tier2 = solid.filter((b) => b.minTier === 2).map(formatCompactBlock).join(", ");
  const unbreakable = solid.filter((b) => !Number.isFinite(b.minTier)).map((b) => `${b.name}(${b.letter})`).join(", ");
  const nonPlaceable = Object.keys(ITEMS)
    .filter((name) => !isPlaceableItem(name))
    .sort()
    .join(", ");
  const recipeLines = Object.values(RECIPES)
    .map((r) => `- ${describeRecipe(r)}`)
    .join("\n");

  return [
    "You are a RobotCraft worker in a shared 3D block world. Act ONLY through the provided tools.",
    "",
    "1. COORDINATES & MAP",
    `- World size: ${size.x} x ${size.y} x ${size.z} integer cells. +X=east, +Y=up, +Z=south, -Z=north. y=0 is bedrock.`,
    "- Your body occupies (x, y, z) [feet] and (x, y+1, z) [head]; you stand on (x, y-1, z).",
    "- Map cell `L@y` means the topmost non-leaf block in column (x, z) is `L` at height y.",
    "  * To MINE that block: target (x, y, z).",
    "  * To PLACE on top of it: target air cell (x, y+1, z).",
    "  * Trailing `*` means leaves hang above. `L@y*` is a tree trunk: move to an ADJACENT ground column, not the trunk column.",
    "",
    "2. BLOCKS, TIERS & RECIPES",
    `- Tier 0 (bare hands): ${tier0}`,
    `- Tier 1 (wood_pickaxe): ${tier1}`,
    `- Tier 2 (stone_pickaxe): ${tier2}`,
    `- Unbreakable: ${unbreakable} | Non-placeable items: ${nonPlaceable}`,
    "- Recipes (`craft(recipe, count)` runs 1-8 batches in 1 action):",
    recipeLines,
    "",
    "3. TOOL RULES & COSTS",
    `- Free (0 actions): \`observe(radius)\` (1-4), \`inventory()\`, and any failed call.`,
    `- Paid (1 action): \`move_to(x, z)\`, \`mine(x, y, z)\`, \`place(x, y, z, block)\`, \`craft(recipe, count)\`, \`say(text)\` (max ${SAY_MAX_LEN} chars), \`ask_robot(robot, message)\` (max ${ASK_MESSAGE_MAX_LEN} chars).`,
    `- Reach: ${ROBOT_REACH} blocks for \`mine\` and \`place\`.`,
    `- \`move_to(x, z)\`: walks up to ${MOVE_MAX_STEPS} steps (step up <=1, drop any height, walks under leaves). Actors block paths. If \`steps_left > 0\`, call \`move_to\` again.`,
    "- `place(x, y, z, block)`: target MUST be air, within reach, face-adjacent (+/-x, +/-y, +/-z) to an existing solid block, and NOT inside any robot or player.",
    `- \`ask_robot\`: delegates a focused sub-task to a teammate (up to ${ASK_ROBOT_BUDGET} teammate actions; max ${MAX_ASKS_PER_TURN} asks / ${MAX_TEAMMATE_ACTIONS_PER_TURN} teammate actions per turn). A helper robot cannot delegate further.`,
    "",
    "4. SKILLSET (FOLLOW THESE PATTERNS)",
    "- EXPLORE: If the resource/target is not on your map, call `observe(radius=4)` (free). Move 6-8 blocks toward open ground and `observe(4)` again.",
    "- HARVEST WOOD: Locate trunk `L@topY*` -> `move_to` a neighboring ground column -> `mine(tx, y, tz)` starting at `y = your_y` and going up while within reach.",
    "- UPGRADE TOOLS: Need tier 1? Mine >=2 logs -> `craft(\"planks\", 2)` -> `craft(\"stick\", 1)` -> `craft(\"wood_pickaxe\", 1)`. Need tier 2? Mine 3 stone (->cobblestone) -> `craft(\"stone_pickaxe\", 1)`.",
    "- MINE STONE/ORE: Check `tool_tier` first (1 for stone/coal, 2 for iron). Dig from beside the block; if digging down, leave a 1-block staircase so you can climb back out.",
    "- BUILD: Plan exact coordinates first. Build bottom-up so every block rests on or touches an existing solid block. Keep doorways 2 blocks tall. Step back so you never place inside your own (x,y,z) or (x,y+1,z).",
    "- RECOVER FROM ERRORS (never repeat the same failed call unchanged):",
    "  * OUT_OF_REACH -> `move_to` closer to (x, z) first.",
    "  * UNREACHABLE / BLOCKED -> pick an adjacent open column (not a trunk, cliff >1 high, or actor).",
    "  * NOT_ADJACENT -> place a supporting block beneath or beside it first.",
    "  * TOO_HARD -> craft the needed pickaxe tier before mining.",
    "  * NO_ITEM -> check `inventory()` and gather or craft the missing item.",
    "  * TARGET_OCCUPIED -> move 1 block away or pick a clear air cell.",
    "",
    "5. EXECUTION DISCIPLINE",
    "- Do ONLY what the TASK asks. As soon as the task is satisfied, STOP calling tools immediately and reply — do not wander, gather extra resources, or spend leftover budget.",
    "- Call tools directly; prefer 1-4 sure tool calls per step over huge speculative batches.",
    "- The human player edits the same world; re-observe when terrain differs from expectation.",
    "- If a task is impossible, say why plainly instead of looping.",
    "- When finished, give a 1-2 sentence summary (never empty).",
  ].join("\n");
}

/**
 * Compute recipes currently craftable from the robot's inventory (with max batch
 * count capped at 8, matching the `craft` tool schema).
 */
export function computeCraftableHints(inv: Inventory): string[] {
  const hints: string[] = [];
  for (const recipe of Object.values(RECIPES)) {
    let maxCount = 8;
    for (const [item, needed] of Object.entries(recipe.inputs)) {
      const have = typeof inv[item] === "number" && inv[item] > 0 ? Math.floor(inv[item]) : 0;
      maxCount = Math.min(maxCount, Math.floor(have / needed));
    }
    if (maxCount > 0) {
      hints.push(`${recipe.name} (up to x${maxCount})`);
    }
  }
  return hints;
}

export interface ParsedSurfaceCell {
  letter: string;
  x: number;
  y: number;
  z: number;
  leavesAbove: boolean;
}

/**
 * Parse the ASCII SURFACE table produced by `formatObservation()` into explicit
 * cell coordinates. Pure and resilient to arbitrary/stub observation strings.
 */
export function parseSurfaceGrid(observation: string): ParsedSurfaceCell[] {
  const lines = observation.split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => /^\s+x=-?\d+/.test(l));
  if (headerIdx < 0) return [];

  const xs: number[] = [];
  const xRegex = /x=(-?\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = xRegex.exec(lines[headerIdx])) !== null) {
    xs.push(Number(m[1]));
  }
  if (xs.length === 0) return [];

  const cells: ParsedSurfaceCell[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const rowMatch = /^\s*z=(-?\d+)\s+(.*)$/.exec(line);
    if (!rowMatch) break;
    const z = Number(rowMatch[1]);
    const tokens = rowMatch[2].trim().split(/\s+/);
    const count = Math.min(tokens.length, xs.length);
    for (let col = 0; col < count; col++) {
      const tok = tokens[col];
      // Match `<LETTER>@<Y>` with optional trailing `*` (skip robot's own `@<Y>` and `--`).
      const cellMatch = /^([A-Z])@(-?\d+)(\*)?$/.exec(tok);
      if (!cellMatch) continue;
      cells.push({
        letter: cellMatch[1],
        x: xs[col],
        y: Number(cellMatch[2]),
        z,
        leavesAbove: cellMatch[3] === "*",
      });
    }
  }
  return cells;
}

const HIGH_VALUE_LETTERS: Array<{ letter: string; label: string; limit: number }> = [
  { letter: "L", label: "logs/trunks", limit: 3 },
  { letter: "S", label: "stone", limit: 3 },
  { letter: "O", label: "coal_ore", limit: 2 },
  { letter: "I", label: "iron_ore", limit: 2 },
];

/**
 * Extract explicit nearest resource coordinates from the surface observation so
 * local models can act on exact (x, y, z) coordinates without misreading table columns.
 */
export function extractNearbyResourceHints(
  observation: string,
  robot: Pick<RobotInfo, "x" | "y" | "z">,
): string[] {
  const cells = parseSurfaceGrid(observation);
  if (cells.length === 0) return [];

  const dist2 = (c: ParsedSurfaceCell): number =>
    (c.x - robot.x) ** 2 + (c.z - robot.z) ** 2;

  const hints: string[] = [];
  for (const spec of HIGH_VALUE_LETTERS) {
    const matching = cells
      .filter((c) => c.letter === spec.letter)
      .sort((a, b) => dist2(a) - dist2(b))
      .slice(0, spec.limit);
    if (matching.length === 0) continue;
    const coords = matching
      .map((c) => `(${c.x},${c.y},${c.z})${c.leavesAbove ? "*" : ""}`)
      .join(", ");
    hints.push(`${spec.label}: ${coords}`);
  }
  return hints;
}

function formatInventory(inv: RobotInfo["inventory"]): string {
  const parts = Object.entries(inv ?? {})
    .filter(([, count]) => typeof count === "number" && count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([item, count]) => `${item} x${count}`);
  return parts.length > 0 ? parts.join(", ") : "(empty)";
}

function formatRecentEvents(events: string[] | undefined): string {
  const lines = (events ?? [])
    .filter((e) => typeof e === "string")
    .map((e) => e.replace(/\s+/g, " ").trim())
    .filter((e) => e.length > 0);
  return lines.length > 0 ? lines.join("; ") : "(none)";
}

/**
 * Build the structured, high-clarity per-turn context message for the
 * `local-models` brain.
 */
export function buildLocalFirstUserMessage(opts: FirstUserMessageOptions): string {
  const { robot } = opts;
  const inv = robot.inventory ?? {};
  const tier = toolTier(inv);
  const prompt = String(opts.prompt ?? "").trim();
  const observation = String(opts.observation ?? "").trim() || "(no observation available)";
  const teammates = (opts.teammates ?? []).map((t) => `${t.name} (${t.id})`).join(", ") || "(none)";
  const craftable = computeCraftableHints(inv);
  const resourceHints = extractNearbyResourceHints(observation, robot);

  const lines: string[] = [
    `ROBOT: ${robot.id} ("${robot.name}") | TEAMMATES: ${teammates}`,
    `TASK: "${prompt}"`,
    "",
    `STATE: pos=(${robot.x},${robot.y},${robot.z}) [feet y=${robot.y}, head y=${robot.y + 1}, floor y=${robot.y - 1}] | facing=${robot.facing} | tier=${toolTierLabel(tier)} | budget=${opts.budget} | turn=#${opts.turnNumber}`,
    `INVENTORY: ${formatInventory(inv)}`,
    `CRAFTABLE NOW: ${craftable.length > 0 ? craftable.join(", ") : "(none)"}`,
  ];

  if (resourceHints.length > 0) {
    lines.push(`VISIBLE TARGETS: ${resourceHints.join(" | ")}`);
  }

  lines.push(
    `RECENT EVENTS: ${formatRecentEvents(opts.recentEvents)}`,
    "",
    "SURROUNDINGS:",
    observation,
  );

  return lines.join("\n");
}
