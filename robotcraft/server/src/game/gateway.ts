/**
 * WebSocket gateway (server side of the protocol in shared/src/protocol.ts).
 *
 * - On connect: send a full `snapshot` (deflated block array + actors + queue).
 * - Handles client messages: `prompt` (enqueue a robot turn), `player_state`
 *   (sanity-checked in WorldSim), and player building (`build_place`,
 *   `build_break`) which reuses the exact same WorldSim rules as robots.
 * - Broadcasts deltas and chat/turn events from the scheduler.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { Delta, ServerMessage } from "shared";
import type { TraceBus } from "../agent/tracer.ts";
import type { Config, IWorldSim } from "../contracts.ts";
import { renderDashboardHtml } from "../dashboard/ui.ts";
import type { Scheduler } from "./scheduler.ts";

export interface GatewayDeps {
  world: IWorldSim;
  scheduler: Scheduler;
  config: Config;
  tracer?: TraceBus;
  onPlayerEvent?: (kind: string, payload: Record<string, unknown>) => void;
}

export interface Gateway {
  broadcast: (msg: ServerMessage) => void;
  close: () => Promise<void>;
  /** Bound TCP port once listening (useful when started with port 0 in tests). */
  getPort: () => number;
  /** Resolves with the bound TCP port once the HTTP/WS server is listening. */
  ready: Promise<number>;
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

export interface DashboardHttpDeps {
  config: Config;
  tracer?: TraceBus;
  sseClients?: Set<http.ServerResponse>;
}

/**
 * Pure HTTP request handler serving the Chrome Agent Logger dashboard and the
 * JSON / NDJSON / SSE trace endpoints. Exported separately so it can be unit
 * tested in-process without binding a TCP port.
 */
export function createDashboardHttpHandler(
  deps: DashboardHttpDeps,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const { config, tracer } = deps;
  const sseClients = deps.sseClients ?? new Set<http.ServerResponse>();
  const dashboardHtml = renderDashboardHtml();

  const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(JSON.stringify(body));
  };

  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = (req.method ?? "GET").toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    if (method === "GET" && (pathname === "/" || pathname === "/dashboard" || pathname === "/logger")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(dashboardHtml);
      return;
    }

    if (method === "GET" && pathname === "/api/traces") {
      const rawLimit = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.trunc(rawLimit)) : 50;
      const robot = url.searchParams.get("robot") ?? undefined;
      sendJson(res, 200, {
        turns: tracer ? tracer.listTurns(limit, robot) : [],
        brain: {
          brain: config.brain,
          model: config.brain === "fake" ? "scripted-demo" : config.model,
        },
        jsonlPath: tracer?.getJsonlPath() ?? null,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/traces/export.jsonl") {
      const rawLimit = Number(url.searchParams.get("limit") ?? "25");
      const limitTurns = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.trunc(rawLimit)) : 25;
      const body = tracer
        ? tracer.exportJsonl({
            turnId: url.searchParams.get("turn") ?? undefined,
            robot: url.searchParams.get("robot") ?? undefined,
            kind: url.searchParams.get("kind") ?? undefined,
            limitTurns,
          })
        : "";
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(body);
      return;
    }

    if (method === "GET" && pathname === "/api/traces/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      const safeWrite = (chunk: string): boolean => {
        if (res.writableEnded || res.destroyed) return false;
        try {
          res.write(chunk);
          return true;
        } catch {
          return false;
        }
      };

      safeWrite(": connected\n\n");
      sseClients.add(res);

      let cleaned = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsub: (() => void) | null = null;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (heartbeat) clearInterval(heartbeat);
        unsub?.();
        sseClients.delete(res);
      };

      unsub = tracer
        ? tracer.subscribe((payload) => {
            if (!safeWrite(`data: ${JSON.stringify(payload)}\n\n`)) cleanup();
          })
        : null;
      heartbeat = setInterval(() => {
        if (!safeWrite(": ping\n\n")) cleanup();
      }, 20_000);
      heartbeat.unref();
      req.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    if (method === "POST" && pathname === "/api/traces/clear") {
      tracer?.clear();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/traces/")) {
      let turnId: string;
      try {
        turnId = decodeURIComponent(pathname.slice("/api/traces/".length));
      } catch {
        sendJson(res, 400, { error: "Invalid turnId encoding" });
        return;
      }
      if (!turnId) {
        sendJson(res, 400, { error: "Missing turnId" });
        return;
      }
      const found = tracer?.getTurn(turnId) ?? null;
      if (!found) {
        sendJson(res, 404, { error: "Turn not found" });
        return;
      }
      sendJson(res, 200, found);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  };
}

export function startGateway(deps: GatewayDeps): Gateway {
  const { world, scheduler, config, tracer } = deps;
  const sseClients = new Set<http.ServerResponse>();
  const httpServer = http.createServer(createDashboardHttpHandler({ config, tracer, sseClients }));

  const getPort = (): number => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") return (addr as AddressInfo).port;
    return config.port;
  };

  const ready = new Promise<number>((resolve, reject) => {
    httpServer.once("listening", () => resolve(getPort()));
    httpServer.once("error", (err) => reject(err));
  });
  // Prevent unhandled rejection if caller doesn't await `ready`
  ready.catch(() => {});

  httpServer.on("error", (err) => {
    console.error("[gateway] http server error:", err);
  });
  httpServer.listen(config.port);

  const wss = new WebSocketServer({ server: httpServer });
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
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
    return new Promise<void>((resolve) => {
      try {
        wss.close(() => {
          if (!httpServer.listening) {
            resolve();
            return;
          }
          httpServer.close(() => resolve());
        });
      } catch {
        resolve();
      }
    });
  };

  return { broadcast, close, getPort, ready };
}
