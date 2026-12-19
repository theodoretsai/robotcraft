import { create } from "zustand";
import { unzlibSync } from "fflate";
import type { BrainStatus, Delta, Facing, Inventory, QueuedTurn, RobotInfo, ServerMessage } from "shared";
import { HOTBAR_ORDER } from "shared";

function decodeBlocks(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return unzlibSync(bytes);
}

export interface ChatEntry {
  id: number;
  kind: "player" | "robot" | "system";
  name: string;
  text: string;
  ts: number;
  /** Robot name a player prompt was addressed to. */
  to?: string;
}

export interface StepEntry {
  id: number;
  turnId: string;
  robotId: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  cost: number;
  summary: string;
  ts: number;
}

export interface RobotView extends RobotInfo {
  busy: boolean;
  thinking: boolean;
  activity: string | null;
}

export interface ActiveTurn {
  turnId: string;
  robotId: string;
  prompt: string;
  used: number;
  phase: "started" | "thinking" | "step";
}

export interface ClientSnapshot {
  size: { x: number; y: number; z: number };
  blocks: Uint8Array;
  player: { x: number; y: number; z: number; yaw: number; pitch: number };
  robots: RobotInfo[];
}

export interface HotbarSlot {
  block: string;
  count: number;
}

/** Placeable blocks currently held, in fixed hotbar order. */
export function getHotbar(inv: Inventory): HotbarSlot[] {
  const slots: HotbarSlot[] = [];
  for (const b of HOTBAR_ORDER) {
    const c = inv[b] ?? 0;
    if (c > 0) slots.push({ block: b, count: c });
  }
  return slots;
}

/** Block name currently selected in the hotbar (null if the hotbar is empty). */
export function getSelectedBlock(state: { playerInventory: Inventory; selectedSlot: number }): string | null {
  const slots = getHotbar(state.playerInventory);
  if (slots.length === 0) return null;
  const idx = Math.max(0, Math.min(state.selectedSlot, slots.length - 1));
  return slots[idx].block;
}

export interface AppState {
  connected: boolean;
  rev: number;
  worldSize: { x: number; y: number; z: number };
  robots: Record<string, RobotView>;
  robotOrder: string[];
  playerName: string;
  playerInventory: Inventory;
  /** Latest known player pose (from snapshot, then updated locally by GameView). */
  playerPose: { x: number; y: number; z: number; yaw: number; pitch: number };
  selectedRobotId: string | null;
  queue: QueuedTurn[];
  activeTurn: ActiveTurn | null;
  steps: StepEntry[];
  chat: ChatEntry[];
  selectedSlot: number;
  turnCap: number;
  brainStatus: BrainStatus | null;
  promptOpen: boolean;
  lastReject: { reason: string; action?: "place" | "break"; ts: number } | null;
  /** Bumped whenever a fresh snapshot arrives; GameView reloads the world on change. */
  snapshotSeq: number;
  snapshot: ClientSnapshot | null;
  /** Deltas waiting for GameView; drained each frame. */
  deltaQueue: Delta[];
  deltaSeq: number;

  setConnected(v: boolean): void;
  selectRobot(id: string | null): void;
  setSelectedSlot(i: number): void;
  setPromptOpen(open: boolean): void;
  updatePlayerPose(p: { x: number; y: number; z: number; yaw: number; pitch: number }): void;
  drainDeltas(): Delta[];
  applyServerMessage(msg: ServerMessage): void;
}

let nextId = 1;

export const useStore = create<AppState>((set, get) => ({
  connected: false,
  rev: 0,
  worldSize: { x: 128, y: 48, z: 128 },
  robots: {},
  robotOrder: [],
  playerName: "Alex",
  playerInventory: {},
  playerPose: { x: 64.5, y: 20, z: 64.5, yaw: 0, pitch: 0 },
  selectedRobotId: null,
  queue: [],
  activeTurn: null,
  steps: [],
  chat: [],
  selectedSlot: 0,
  turnCap: 10,
  brainStatus: null,
  promptOpen: false,
  lastReject: null,
  snapshotSeq: 0,
  snapshot: null,
  deltaQueue: [],
  deltaSeq: 0,

  setConnected(v) {
    set({ connected: v });
  },

  selectRobot(id) {
    set({ selectedRobotId: id });
  },

  setSelectedSlot(i) {
    set({ selectedSlot: Math.max(0, Math.min(8, i)) });
  },

  setPromptOpen(open) {
    set({ promptOpen: open });
  },

  updatePlayerPose(p) {
    set({ playerPose: p });
  },

  drainDeltas() {
    const q = get().deltaQueue;
    if (q.length === 0) return [];
    set({ deltaQueue: [] });
    return q;
  },

  applyServerMessage(msg) {
    const s = get();
    switch (msg.type) {
      case "snapshot": {
        let blocks: Uint8Array;
        try {
          blocks = decodeBlocks(msg.blocksB64);
        } catch (e) {
          console.error("failed to decode snapshot blocks", e);
          return;
        }
        const robots: Record<string, RobotView> = {};
        for (const r of msg.robots) {
          robots[r.id] = {
            ...r,
            busy: msg.activeTurn?.robotId === r.id,
            thinking: msg.activeTurn?.robotId === r.id,
            activity: null,
          };
        }
        const activeTurn: ActiveTurn | null = msg.activeTurn
          ? {
              turnId: msg.activeTurn.turnId,
              robotId: msg.activeTurn.robotId,
              prompt: msg.activeTurn.prompt,
              used: 0,
              phase: "started",
            }
          : null;
        set({
          rev: msg.rev,
          worldSize: msg.size,
          robots,
          robotOrder: msg.robots.map((r) => r.id),
          playerName: msg.player.name,
          playerInventory: { ...msg.player.inventory },
          playerPose: { x: msg.player.x, y: msg.player.y, z: msg.player.z, yaw: msg.player.yaw, pitch: msg.player.pitch },
          queue: msg.queue,
          turnCap: msg.turnCap,
          brainStatus: msg.brain ?? s.brainStatus,
          activeTurn,
          selectedRobotId: s.selectedRobotId ?? msg.robots[0]?.id ?? null,
          snapshotSeq: s.snapshotSeq + 1,
          snapshot: {
            size: msg.size,
            blocks,
            player: { x: msg.player.x, y: msg.player.y, z: msg.player.z, yaw: msg.player.yaw, pitch: msg.player.pitch },
            robots: msg.robots,
          },
          deltaQueue: [],
          deltaSeq: 0,
        });
        // drop steps that belong to robots/turns no longer active
        if (!activeTurn) set({ steps: [] });
        return;
      }
      case "delta": {
        const robots = { ...s.robots };
        const deltaQueue = s.deltaQueue.slice();
        for (const ch of msg.changes) {
          if (ch.kind === "block") {
            deltaQueue.push(ch);
          } else if (ch.kind === "robot") {
            const r = robots[ch.id];
            if (r) {
              robots[ch.id] = { ...r, x: ch.x, y: ch.y, z: ch.z, facing: ch.facing as Facing };
            }
            deltaQueue.push(ch);
          } else if (ch.kind === "inventory") {
            if (ch.actor === "player") {
              set({ playerInventory: { ...ch.items } });
            } else if (robots[ch.actor]) {
              robots[ch.actor] = { ...robots[ch.actor], inventory: { ...ch.items } };
            }
          }
        }
        set({ rev: msg.rev, robots, deltaQueue, deltaSeq: s.deltaSeq + 1 });
        return;
      }
      case "chat": {
        const entry: ChatEntry = {
          id: nextId++,
          kind: msg.from.kind,
          name: msg.from.name,
          text: msg.text,
          ts: Date.now(),
          to: msg.to,
        };
        set({ chat: [...s.chat.slice(-99), entry] });
        return;
      }
      case "queue": {
        set({ queue: msg.items });
        return;
      }
      case "build_reject": {
        set({ lastReject: { reason: msg.reason, action: msg.action, ts: Date.now() } });
        return;
      }
      case "brain_status": {
        set({ brainStatus: msg.status });
        return;
      }
      case "turn": {
        const robots = { ...s.robots };
        if (msg.phase === "started") {
          const r = robots[msg.robotId];
          if (r) robots[msg.robotId] = { ...r, busy: true, thinking: true, activity: null };
          set({
            robots,
            queue: s.queue.filter((q) => q.turnId !== msg.turnId),
            activeTurn: { turnId: msg.turnId, robotId: msg.robotId, prompt: msg.prompt, used: 0, phase: "started" },
            steps: s.steps.filter((st) => st.turnId === msg.turnId),
          });
        } else if (msg.phase === "thinking") {
          const r = robots[msg.robotId];
          if (r) robots[msg.robotId] = { ...r, busy: true, thinking: true };
          if (s.activeTurn && s.activeTurn.turnId === msg.turnId) {
            set({ robots, activeTurn: { ...s.activeTurn, phase: "thinking" } });
          } else {
            set({ robots });
          }
        } else if (msg.phase === "step") {
          const r = robots[msg.robotId];
          if (r) robots[msg.robotId] = { ...r, busy: true, thinking: false, activity: msg.summary };
          const at = s.activeTurn && s.activeTurn.turnId === msg.turnId ? { ...s.activeTurn, used: s.activeTurn.used + msg.cost, phase: "step" as const } : s.activeTurn;
          const entry: StepEntry = {
            id: nextId++,
            turnId: msg.turnId,
            robotId: msg.robotId,
            tool: msg.tool,
            args: msg.args,
            ok: msg.ok,
            cost: msg.cost,
            summary: msg.summary,
            ts: Date.now(),
          };
          set({ robots, activeTurn: at, steps: [...s.steps.slice(-99), entry] });
        } else if (msg.phase === "ended") {
          const r = robots[msg.robotId];
          if (r) robots[msg.robotId] = { ...r, busy: false, thinking: false, activity: null };
          set({
            robots,
            activeTurn: s.activeTurn && s.activeTurn.turnId === msg.turnId ? null : s.activeTurn,
          });
        }
        return;
      }
    }
  },
}));
