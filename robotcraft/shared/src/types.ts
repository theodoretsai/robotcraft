/** Shared primitive types used across sim, protocol, and client. */

export type Inventory = Record<string, number>;

export type Facing = "north" | "east" | "south" | "west";

export const FACING_DELTAS: Record<Facing, { dx: number; dz: number }> = {
  north: { dx: 0, dz: -1 },
  east: { dx: 1, dz: 0 },
  south: { dx: 0, dz: 1 },
  west: { dx: -1, dz: 0 },
};

/** Turn order used to describe facing to the LLM. */
export const FACING_LABEL: Record<Facing, string> = {
  north: "north(-z)",
  east: "east(+x)",
  south: "south(+z)",
  west: "west(-x)",
};

export type SimErrorCode =
  | "OUT_OF_REACH"
  | "NOT_ADJACENT"
  | "BLOCKED"
  | "NO_ITEM"
  | "TOO_HARD"
  | "UNBREAKABLE"
  | "TARGET_OCCUPIED"
  | "UNREACHABLE"
  | "BAD_ARGUMENT"
  | "BUDGET_EXHAUSTED";

export type ToolResult =
  | { ok: true; cost: 0 | 1; data: Record<string, unknown> }
  | { ok: false; cost: 0; error: { code: SimErrorCode; message: string } };

export function makeError(code: SimErrorCode, message: string): ToolResult {
  return { ok: false, cost: 0, error: { code, message } };
}

export function makeOk(cost: 0 | 1, data: Record<string, unknown>): ToolResult {
  return { ok: true, cost, data };
}
