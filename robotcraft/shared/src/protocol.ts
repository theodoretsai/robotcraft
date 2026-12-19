import type { Facing, Inventory } from "./types.ts";

export interface RobotInfo {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  z: number;
  facing: Facing;
  inventory: Inventory;
}

export interface PlayerInfo {
  name: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  inventory: Inventory;
}

export interface QueuedTurn {
  turnId: string;
  robotId: string;
  prompt: string;
  by: string;
}

export type Delta =
  | { kind: "block"; x: number; y: number; z: number; id: number }
  | {
      kind: "robot";
      id: string;
      x: number;
      y: number;
      z: number;
      facing: Facing;
      /** Cells walked during this action, from start (exclusive) to end (inclusive), for animation. */
      path?: [number, number, number][];
    }
  | { kind: "inventory"; actor: string; items: Inventory };

export interface ChatFrom {
  kind: "player" | "robot" | "system";
  id: string;
  name: string;
}

export type TurnMessage =
  | { type: "turn"; phase: "started"; turnId: string; robotId: string; prompt: string }
  | { type: "turn"; phase: "thinking"; turnId: string; robotId: string }
  | {
      type: "turn";
      phase: "step";
      turnId: string;
      robotId: string;
      tool: string;
      args: Record<string, unknown>;
      ok: boolean;
      cost: number;
      summary: string;
    }
  | {
      type: "turn";
      phase: "ended";
      turnId: string;
      robotId: string;
      reply: string;
      actionsUsed: number;
      error?: string;
    };

export interface LocalModelEntry {
  name: string;
  sizeBytes?: number;
  parameterSize?: string;
  quantization?: string;
}

export interface BrainStatus {
  brain: "local-models" | "claude" | "fake";
  model: string;
  baseUrl?: string;
  reachable: boolean;
  models: LocalModelEntry[];
  pulling?: {
    model: string;
    status: string;
    percent?: number;
  } | null;
}

export type ServerMessage =
  | {
      type: "snapshot";
      rev: number;
      size: { x: number; y: number; z: number };
      /** zlib-compressed Uint8Array of block ids, base64-encoded. */
      blocksB64: string;
      player: PlayerInfo;
      robots: RobotInfo[];
      queue: QueuedTurn[];
      turnCap: number;
      activeTurn: { turnId: string; robotId: string; prompt: string } | null;
      brain?: BrainStatus;
    }
  | { type: "delta"; rev: number; changes: Delta[] }
  | { type: "chat"; from: ChatFrom; text: string; turnId?: string; /** Robot name a player prompt was addressed to. */ to?: string }
  | TurnMessage
  | { type: "queue"; items: QueuedTurn[] }
  | { type: "build_reject"; reason: string; action?: "place" | "break" }
  | { type: "brain_status"; status: BrainStatus };

export type ClientMessage =
  | { type: "prompt"; robotId: string; text: string }
  | { type: "player_state"; x: number; y: number; z: number; yaw: number; pitch: number }
  | { type: "build_place"; x: number; y: number; z: number; block: string }
  | { type: "build_break"; x: number; y: number; z: number }
  | { type: "model_list" }
  | { type: "model_set"; model: string };

export const WS_PORT = 8787;

/** Persisted world snapshot (also used by WorldSim.serialize/load). */
export interface SaveData {
  seed: number;
  size: { x: number; y: number; z: number };
  rev: number;
  blocks: Uint8Array;
  robots: RobotInfo[];
  player: PlayerInfo;
}
