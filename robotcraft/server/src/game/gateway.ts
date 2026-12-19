/**
 * WebSocket gateway (server side of the protocol in shared/src/protocol.ts).
 *
 * - On connect: send a full `snapshot` (deflated block array + actors + queue).
 * - Handles client messages: `prompt` (enqueue a robot turn), `player_state`
 *   (sanity-checked in WorldSim), and player building (`build_place`,
 *   `build_break`) which reuses the exact same WorldSim rules as robots.
 * - Broadcasts deltas and chat/turn events from the scheduler.
 */
import zlib from "node:zlib";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { BrainStatus, Delta, ServerMessage } from "shared";
import type { Config, IWorldSim } from "../contracts.ts";
import type { Scheduler } from "./scheduler.ts";

export interface GatewayDeps {
  world: IWorldSim;
  scheduler: Scheduler;
  config: Config;
  onPlayerEvent?: (kind: string, payload: Record<string, unknown>) => void;
  getBrainStatus?: () => BrainStatus;
  onListModels?: () => Promise<void>;
  onSelectModel?: (model: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface Gateway {
  broadcast: (msg: ServerMessage) => void;
  close: () => Promise<void>;
}

const SYSTEM_FROM = { kind: "system", id: "system", name: "System" } as const;
const PLAYER_ACTOR = { kind: "player", id: "player" } as const;

function rawToText(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

export function startGateway(deps: GatewayDeps): Gateway {
  const { world, scheduler, config } = deps;
  const wss = new WebSocketServer({ port: config.port });
  const sockets = new Set<WebSocket>();

  wss.on("error", (err) => {
    console.error("[gateway] websocket server error:", err);
  });

  /** Serialize once and send to every OPEN socket. */
  const broadcast = (msg: ServerMessage): void => {
    if (sockets.size === 0) return;
    let data: string;
    try {
      data = JSON.stringify(msg);
    } catch (err) {
      console.error("[gateway] failed to serialize broadcast:", err);
      return;
    }
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(data);
        } catch (err) {
          console.error("[gateway] broadcast send failed:", err);
        }
      }
    }
  };

  const sendTo = (ws: WebSocket, msg: ServerMessage): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      console.error("[gateway] send failed:", err);
    }
  };

  const notifyPlayerEvent = (kind: string, payload: Record<string, unknown>): void => {
    if (!deps.onPlayerEvent) return;
    try {
      deps.onPlayerEvent(kind, payload);
    } catch (err) {
      console.error("[gateway] onPlayerEvent hook failed:", err);
    }
  };

  const broadcastDeltas = (deltas: Delta[]): void => {
    if (deltas.length === 0) return;
    broadcast({ type: "delta", rev: world.rev, changes: deltas });
  };

  const sendSnapshot = (ws: WebSocket): void => {
    const save = world.serialize();
    const blocksB64 = zlib.deflateSync(Buffer.from(save.blocks)).toString("base64");
    const brain = deps.getBrainStatus?.();
    sendTo(ws, {
      type: "snapshot",
      rev: save.rev,
      size: save.size,
      blocksB64,
      player: save.player,
      robots: save.robots,
      queue: scheduler.getQueue(),
      turnCap: config.actionsPerTurn,
      activeTurn: scheduler.getActive(),
      ...(brain ? { brain } : {}),
    });
  };

  const handlePrompt = (ws: WebSocket, msg: Record<string, unknown>): void => {
    const robotId = msg.robotId;
    const text = msg.text;
    if (typeof robotId !== "string" || typeof text !== "string") {
      sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: "Invalid prompt." });
      return;
    }
    const res = scheduler.enqueue(robotId, text, "player");
    if (!res.ok) {
      sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: res.error });
    }
  };

  const handlePlayerState = (msg: Record<string, unknown>): void => {
    const { x, y, z, yaw, pitch } = msg;
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z) || !isFiniteNumber(yaw) || !isFiniteNumber(pitch)) {
      return; // malformed report: ignore
    }
    // WorldSim validates bounds, solid overlap and speed; the result is advisory.
    world.updatePlayerState({ x, y, z, yaw, pitch });
  };

  const handleBuildPlace = (ws: WebSocket, msg: Record<string, unknown>): void => {
    const { x, y, z, block } = msg;
    if (!isInt(x) || !isInt(y) || !isInt(z) || typeof block !== "string" || block.trim() === "") {
      sendTo(ws, { type: "build_reject", reason: "Invalid place request.", action: "place" });
      return;
    }
    const res = world.apply(PLAYER_ACTOR, { type: "place", x, y, z, block });
    broadcastDeltas(world.drainDeltas());
    if (!res.result.ok) {
      sendTo(ws, { type: "build_reject", reason: res.result.error.message, action: "place" });
      return;
    }
    scheduler.noteEvent(`player placed ${block} at (${x},${y},${z})`);
    notifyPlayerEvent("place", {
      actor: "player",
      x,
      y,
      z,
      block,
      rev: world.rev,
      result: res.result.data,
    });
  };

  const handleBuildBreak = (ws: WebSocket, msg: Record<string, unknown>): void => {
    const { x, y, z } = msg;
    if (!isInt(x) || !isInt(y) || !isInt(z)) {
      sendTo(ws, { type: "build_reject", reason: "Invalid break request.", action: "break" });
      return;
    }
    const res = world.apply(PLAYER_ACTOR, { type: "mine", x, y, z });
    broadcastDeltas(world.drainDeltas());
    if (!res.result.ok) {
      sendTo(ws, { type: "build_reject", reason: res.result.error.message, action: "break" });
      return;
    }
    scheduler.noteEvent(`player broke a block at (${x},${y},${z})`);
    notifyPlayerEvent("break", {
      actor: "player",
      x,
      y,
      z,
      rev: world.rev,
      result: res.result.data,
    });
  };

  const handleModelList = (): void => {
    if (!deps.onListModels) return;
    void deps.onListModels().catch((err) => {
      console.error("[gateway] onListModels failed:", err);
    });
  };

  const handleModelSet = (ws: WebSocket, msg: Record<string, unknown>): void => {
    const raw = typeof msg.model === "string" ? msg.model.trim() : "";
    if (!raw || raw.length > 120 || !/^[a-zA-Z0-9._:/-]+$/.test(raw)) {
      sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: "Invalid Ollama model name." });
      return;
    }
    if (!deps.onSelectModel) {
      sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: "Model switching is not enabled." });
      return;
    }
    void deps
      .onSelectModel(raw)
      .then((res) => {
        if (!res.ok) {
          sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: res.error });
        }
      })
      .catch((err) => {
        console.error("[gateway] onSelectModel failed:", err);
        sendTo(ws, { type: "chat", from: { ...SYSTEM_FROM }, text: "Failed to switch model." });
      });
  };

  const handleMessage = (ws: WebSocket, raw: RawData): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawToText(raw));
    } catch {
      return; // invalid JSON: ignore
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    switch (msg.type) {
      case "prompt":
        handlePrompt(ws, msg);
        return;
      case "player_state":
        handlePlayerState(msg);
        return;
      case "build_place":
        handleBuildPlace(ws, msg);
        return;
      case "build_break":
        handleBuildBreak(ws, msg);
        return;
      case "model_list":
        handleModelList();
        return;
      case "model_set":
        handleModelSet(ws, msg);
        return;
      default:
        return; // unknown message type: ignore
    }
  };

  wss.on("connection", (ws: WebSocket) => {
    sockets.add(ws);
    ws.on("close", () => {
      sockets.delete(ws);
    });
    ws.on("error", (err) => {
      console.error("[gateway] client socket error:", err);
      sockets.delete(ws);
    });

    try {
      sendSnapshot(ws);
    } catch (err) {
      console.error("[gateway] failed to build snapshot:", err);
    }

    ws.on("message", (raw: RawData) => {
      try {
        handleMessage(ws, raw);
      } catch (err) {
        console.error("[gateway] failed to handle message:", err);
      }
    });
  });

  const close = (): Promise<void> => {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    sockets.clear();
    return new Promise<void>((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  return { broadcast, close };
}
