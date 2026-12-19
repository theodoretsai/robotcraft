/**
 * Conversion between the MCP tool surface and Claude tool definitions, plus
 * compact human-readable summaries of MCP tool results (used for UI step
 * events, event rows and recent-events context).
 */
import { BLOCK_BY_ID } from "shared";
import type { McpToolInfo } from "../contracts.ts";

/**
 * Convert MCP `tools/list` entries into Anthropic tool definitions.
 * `strict: true` guarantees schema-valid arguments; the prompt-cache breakpoint
 * sits on the LAST tool so tools + system are cached together as one prefix.
 */
export function toAnthropicTools(tools: McpToolInfo[]): any[] {
  const list = Array.isArray(tools) ? tools : [];
  return list.map((t, i) => {
    const def: Record<string, unknown> = {
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      strict: true,
    };
    if (i === list.length - 1) {
      def.cache_control = { type: "ephemeral" };
    }
    return def;
  });
}

/**
 * Convert MCP `tools/list` entries into OpenAI-compatible function tool
 * definitions (used by local open-weight runtimes: Ollama, vLLM, llama-server, LM Studio).
 */
export function toOpenAiTools(tools: McpToolInfo[]): Array<{
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}> {
  const list = Array.isArray(tools) ? tools : [];
  return list.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

export interface StepSummary {
  ok: boolean;
  cost: number;
  summary: string;
  chat?: string;
}

const MAX_SUMMARY_LEN = 160;

function truncate(text: string, max: number = MAX_SUMMARY_LEN): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
}

function coord(v: unknown): string {
  return typeof v === "number" && Number.isFinite(v) ? String(v) : "?";
}

function xyz(x: unknown, y: unknown, z: unknown): string {
  return `(${coord(x)},${coord(y)},${coord(z)})`;
}

/** Accepts [x,y,z] or {x,y,z}; returns "(x,y,z)" or null. */
function extractXyz(v: unknown): string | null {
  if (Array.isArray(v) && v.length >= 3) {
    const [x, y, z] = v;
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y) &&
      typeof z === "number" &&
      Number.isFinite(z)
    ) {
      return xyz(x, y, z);
    }
    return null;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (
      typeof o.x === "number" &&
      Number.isFinite(o.x) &&
      typeof o.y === "number" &&
      Number.isFinite(o.y) &&
      typeof o.z === "number" &&
      Number.isFinite(o.z)
    ) {
      return xyz(o.x, o.y, o.z);
    }
  }
  return null;
}

/** Block name from a string, a numeric block id, or an object with name/block. */
function blockNameValue(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) {
    const def = BLOCK_BY_ID[Math.trunc(v)];
    if (def) return def.name;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.name === "string" && o.name.trim()) return o.name.trim();
    if (typeof o.block === "string" && o.block.trim()) return o.block.trim();
  }
  return null;
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/**
 * Summarize one MCP tool call result for the UI/event log.
 * - `observe` is free text, so it is summarized without parsing.
 * - Everything else must be a JSON ToolResult; malformed output is reported as
 *   `invalid tool output` (cost 0) rather than throwing.
 */
export function summarizeToolResult(
  tool: string,
  args: Record<string, unknown>,
  text: string,
): StepSummary {
  if (tool === "observe") {
    return { ok: true, cost: 0, summary: "observed surroundings" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, cost: 0, summary: "invalid tool output" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, cost: 0, summary: "invalid tool output" };
  }
  const result = parsed as Record<string, unknown>;
  if (typeof result.ok !== "boolean") {
    return { ok: false, cost: 0, summary: "invalid tool output" };
  }

  if (!result.ok) {
    const err =
      result.error && typeof result.error === "object"
        ? (result.error as Record<string, unknown>)
        : {};
    const code = nonEmptyString(err.code) ?? "ERROR";
    const message = nonEmptyString(err.message) ?? "action failed";
    return { ok: false, cost: 0, summary: truncate(`failed: ${code} - ${message}`) };
  }

  const data =
    result.data && typeof result.data === "object"
      ? (result.data as Record<string, unknown>)
      : {};
  const safeArgs = args && typeof args === "object" ? args : {};
  const cost = typeof result.cost === "number" && result.cost > 0 ? 1 : 0;

  switch (tool) {
    case "move_to": {
      const pos =
        extractXyz(data.moved_to) ?? extractXyz(data.pos) ?? extractXyz(data.position);
      let summary = pos ? `moved to ${pos}` : "moved";
      if (data.arrived === true) {
        summary += ", arrived";
      } else if (typeof data.steps_left === "number" && Number.isFinite(data.steps_left)) {
        summary += `, ${data.steps_left} steps left`;
      }
      return { ok: true, cost, summary: truncate(summary) };
    }
    case "mine": {
      const block = blockNameValue(data.block) ?? "block";
      const where = extractXyz(data.pos) ?? xyz(safeArgs.x, safeArgs.y, safeArgs.z);
      return { ok: true, cost, summary: truncate(`mined ${block} at ${where}`) };
    }
    case "place": {
      const block =
        blockNameValue(safeArgs.block) ??
        blockNameValue(data.block) ??
        blockNameValue(data.placed) ??
        "block";
      const where = extractXyz(data.pos) ?? xyz(safeArgs.x, safeArgs.y, safeArgs.z);
      return { ok: true, cost, summary: truncate(`placed ${block} at ${where}`) };
    }
    case "craft": {
      const recipe = nonEmptyString(data.recipe) ?? nonEmptyString(safeArgs.recipe) ?? "recipe";
      const rawCount = typeof data.count === "number" ? data.count : safeArgs.count;
      const count = typeof rawCount === "number" && Number.isFinite(rawCount) ? rawCount : 1;
      return { ok: true, cost, summary: truncate(`crafted ${recipe} x${count}`) };
    }
    case "say": {
      const chatText = String(safeArgs.text ?? data.text ?? "");
      return {
        ok: true,
        cost,
        summary: truncate(`said: "${chatText}"`),
        chat: chatText,
      };
    }
    case "inventory": {
      return { ok: true, cost, summary: "checked inventory" };
    }
    default: {
      const fallback = nonEmptyString(data.summary) ?? `${tool} ok`;
      return { ok: true, cost, summary: truncate(fallback) };
    }
  }
}

/** Build an Anthropic `tool_result` content block referencing the tool_use id. */
export function toolResultBlock(toolUseId: string, text: string): any {
  return {
    type: "tool_result",
    tool_use_id: toolUseId,
    content: text,
  };
}
