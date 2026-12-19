import { WS_PORT, type ClientMessage, type ServerMessage } from "shared";
import { useStore } from "./store";

let ws: WebSocket | null = null;
let retry = 0;
let reconnectTimer: number | null = null;

export function connect(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const url = `ws://${location.hostname}:${WS_PORT}`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.onopen = () => {
    retry = 0;
    useStore.getState().setConnected(true);
  };
  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as ServerMessage;
      useStore.getState().applyServerMessage(msg);
    } catch (e) {
      console.error("bad server message", e);
    }
  };
  socket.onclose = () => {
    if (ws === socket) ws = null;
    useStore.getState().setConnected(false);
    scheduleReconnect();
  };
  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  };
}

function scheduleReconnect(): void {
  if (reconnectTimer != null) return;
  const delay = Math.min(4000, 400 * 2 ** Math.min(retry++, 4));
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

export function send(msg: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

export function sendPrompt(robotId: string, text: string): boolean {
  return send({ type: "prompt", robotId, text });
}

export function sendPlayerState(x: number, y: number, z: number, yaw: number, pitch: number): boolean {
  return send({ type: "player_state", x, y, z, yaw, pitch });
}

export function sendBuildPlace(x: number, y: number, z: number, block: string): boolean {
  return send({ type: "build_place", x, y, z, block });
}

export function sendBuildBreak(x: number, y: number, z: number): boolean {
  return send({ type: "build_break", x, y, z });
}

export function sendModelList(): boolean {
  return send({ type: "model_list" });
}

export function sendModelSet(model: string): boolean {
  return send({ type: "model_set", model });
}
