/**
 * TraceBus: structured real-time & persisted observability stream for RobotCraft.
 *
 * Powers three monitoring surfaces simultaneously:
 *   1. Chrome Agent Logger dashboard (`http://localhost:<port>/dashboard`) via SSE
 *   2. HTTP JSON & NDJSON APIs (`/api/traces`, `/api/traces/:turnId`, `/api/traces/export.jsonl`)
 *   3. Optional append-only JSONL file (`TRACE_LOG_PATH`) + CLI (`npm run logs`)
 *      so coding agents and scripts can grep, tail, or inspect logs directly.
 */
import fs from "node:fs";
import path from "node:path";
import type { Store } from "../db/store.ts";

export type TraceEventKind =
  | "turn_start"
  | "llm_round"
  | "observation"
  | "atomic_step"
  | "turn_end"
  | "note";

export interface TraceEvent {
  id: number;
  turnId: string;
  ts: number;
  kind: TraceEventKind;
  data: Record<string, unknown>;
}

export interface TraceTurnSummary {
  turnId: string;
  robotId: string;
  robotName: string;
  robotColor: string;
  prompt: string;
  brain: string;
  model: string;
  status: "running" | "done" | "error";
  startedAt: number;
  endedAt?: number;
  reply?: string;
  error?: string;
  actionsUsed: number;
  llmRounds: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  eventCount: number;
  hasErrors: boolean;
}

export type TraceBroadcast =
  | { type: "event"; event: TraceEvent; summary: TraceTurnSummary }
  | { type: "cleared" };

export interface TraceBusOptions {
  store?: Store | null;
  /** Optional append-only JSONL file path for coding-agent / tail monitoring. */
  jsonlPath?: string | null;
  maxTurnsInMemory?: number;
  maxEventsPerTurn?: number;
}

export interface TraceExportFilter {
  turnId?: string;
  robot?: string;
  kind?: string;
  limitTurns?: number;
}

type Listener = (msg: TraceBroadcast) => void;

const DEFAULT_MAX_TURNS = 60;
const DEFAULT_MAX_EVENTS_PER_TURN = 2000;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

function safeColor(v: unknown, fallback = "#ff8c42"): string {
  return typeof v === "string" && HEX_COLOR_RE.test(v.trim()) ? v.trim() : fallback;
}

export class TraceBus {
  private readonly store: Store | null;
  private readonly jsonlPath: string | null;
  private readonly maxTurns: number;
  private readonly maxEventsPerTurn: number;
  private readonly turns = new Map<string, { summary: TraceTurnSummary; events: TraceEvent[]; maxEventId: number }>();
  private order: string[] = [];
  private readonly listeners = new Set<Listener>();
  private nextLocalId = 1;
  private jsonlDirReady = false;

  constructor(opts?: Store | TraceBusOptions | null) {
    if (opts && typeof (opts as Store).loadRecentTraceEvents === "function") {
      this.store = opts as Store;
      this.jsonlPath = null;
      this.maxTurns = DEFAULT_MAX_TURNS;
      this.maxEventsPerTurn = DEFAULT_MAX_EVENTS_PER_TURN;
    } else {
      const o = (opts ?? {}) as TraceBusOptions;
      this.store = o.store ?? null;
      const rawPath = typeof o.jsonlPath === "string" ? o.jsonlPath.trim() : "";
      this.jsonlPath = rawPath || null;
      this.maxTurns = Math.max(1, Math.trunc(o.maxTurnsInMemory ?? DEFAULT_MAX_TURNS));
      this.maxEventsPerTurn = Math.max(20, Math.trunc(o.maxEventsPerTurn ?? DEFAULT_MAX_EVENTS_PER_TURN));
    }

    if (this.store) {
      this.hydrateFromStore();
    }
  }

  getJsonlPath(): string | null {
    return this.jsonlPath;
  }

  private hydrateFromStore(): void {
    if (!this.store) return;
    try {
      const rows = this.store.loadRecentTraceEvents(this.maxTurns);
      let maxSeenId = 0;
      for (const row of rows) {
        if (row.id > maxSeenId) maxSeenId = row.id;
        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.payload);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>;
          }
        } catch {
          data = { raw: row.payload };
        }
        const ev: TraceEvent = {
          id: row.id,
          turnId: row.turnId,
          ts: row.ts,
          kind: (row.kind as TraceEventKind) || "note",
          data,
        };
        this.applyEventInMemory(ev);
      }
      if (maxSeenId >= this.nextLocalId) {
        this.nextLocalId = maxSeenId + 1;
      }
      // Sort turns chronologically (oldest first in `this.order`, newest at end)
      this.order.sort((a, b) => {
        const ea = this.turns.get(a);
        const eb = this.turns.get(b);
        if (!ea || !eb) return 0;
        if (ea.summary.startedAt !== eb.summary.startedAt) {
          return ea.summary.startedAt - eb.summary.startedAt;
        }
        return ea.maxEventId - eb.maxEventId;
      });
      // Any turn left "running" before a restart is marked interrupted
      for (const entry of this.turns.values()) {
        if (entry.summary.status === "running") {
          entry.summary.status = "error";
          entry.summary.error = "interrupted (server restarted)";
          entry.summary.hasErrors = true;
        }
      }
    } catch (err) {
      console.error("[tracer] failed to hydrate traces from SQLite:", err);
    }
  }

  private ensureTurn(
    turnId: string,
    ts: number,
  ): { summary: TraceTurnSummary; events: TraceEvent[]; maxEventId: number } {
    let entry = this.turns.get(turnId);
    if (!entry) {
      entry = {
        summary: {
          turnId,
          robotId: "",
          robotName: "Robot",
          robotColor: "#ff8c42",
          prompt: "",
          brain: "",
          model: "",
          status: "running",
          startedAt: ts,
          actionsUsed: 0,
          llmRounds: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          eventCount: 0,
          hasErrors: false,
        },
        events: [],
        maxEventId: 0,
      };
      this.turns.set(turnId, entry);
      this.order.push(turnId);
      while (this.order.length > this.maxTurns) {
        const oldest = this.order.shift()!;
        this.turns.delete(oldest);
      }
    }
    return entry;
  }

  private applyEventInMemory(ev: TraceEvent): TraceTurnSummary {
    const entry = this.ensureTurn(ev.turnId, ev.ts);
    const s = entry.summary;
    const d = ev.data;

    if (entry.events.length < this.maxEventsPerTurn) {
      entry.events.push(ev);
    } else if (ev.kind === "turn_end") {
      // Always retain turn_end even on capped turns
      entry.events[entry.events.length - 1] = ev;
    }
    if (ev.id > entry.maxEventId) entry.maxEventId = ev.id;
    s.eventCount += 1;

    if (ev.kind === "turn_start") {
      if (typeof d.robotId === "string") s.robotId = d.robotId;
      if (typeof d.robotName === "string") s.robotName = d.robotName;
      s.robotColor = safeColor(d.robotColor, s.robotColor);
      if (typeof d.prompt === "string") s.prompt = d.prompt;
      if (typeof d.brain === "string") s.brain = d.brain;
      if (typeof d.model === "string") s.model = d.model;
      s.startedAt = ev.ts;
      s.status = "running";
    } else if (ev.kind === "llm_round") {
      s.llmRounds += 1;
      const u = d.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined;
      if (u) {
        s.inputTokens += Number.isFinite(Number(u.inputTokens)) ? Number(u.inputTokens) : 0;
        s.outputTokens += Number.isFinite(Number(u.outputTokens)) ? Number(u.outputTokens) : 0;
        s.cacheReadTokens += Number.isFinite(Number(u.cacheReadTokens)) ? Number(u.cacheReadTokens) : 0;
      }
    } else if (ev.kind === "atomic_step") {
      const cost = typeof d.cost === "number" && Number.isFinite(d.cost) ? d.cost : 0;
      if (cost > 0) s.actionsUsed += cost;
      if (d.ok === false) s.hasErrors = true;
    } else if (ev.kind === "turn_end") {
      s.endedAt = ev.ts;
      if (typeof d.reply === "string") s.reply = d.reply;
      if (typeof d.actionsUsed === "number" && Number.isFinite(d.actionsUsed)) {
        s.actionsUsed = d.actionsUsed;
      }
      if (typeof d.error === "string" && d.error) {
        s.status = "error";
        s.error = d.error;
        s.hasErrors = true;
      } else {
        s.status = "done";
      }
      const u = d.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined;
      if (u) {
        if (Number.isFinite(Number(u.inputTokens))) s.inputTokens = Number(u.inputTokens);
        if (Number.isFinite(Number(u.outputTokens))) s.outputTokens = Number(u.outputTokens);
        if (Number.isFinite(Number(u.cacheReadTokens))) s.cacheReadTokens = Number(u.cacheReadTokens);
      }
    }

    return s;
  }

  private appendJsonl(ev: TraceEvent): void {
    if (!this.jsonlPath) return;
    try {
      if (!this.jsonlDirReady) {
        fs.mkdirSync(path.dirname(path.resolve(this.jsonlPath)), { recursive: true });
        this.jsonlDirReady = true;
      }
      fs.appendFileSync(this.jsonlPath, `${JSON.stringify(ev)}\n`, "utf8");
    } catch (err) {
      console.error("[tracer] failed to append JSONL trace:", err);
    }
  }

  emit(turnId: string, kind: TraceEventKind, data: Record<string, unknown>): TraceEvent {
    const ts = Date.now();
    let id = this.nextLocalId++;
    if (this.store) {
      try {
        const persistedId = this.store.insertTraceEvent(turnId, ts, kind, JSON.stringify(data));
        if (persistedId > 0) {
          id = persistedId;
          if (id >= this.nextLocalId) this.nextLocalId = id + 1;
        }
      } catch (err) {
        console.error("[tracer] failed to persist trace event:", err);
      }
    }

    const ev: TraceEvent = { id, turnId, ts, kind, data };
    const summary = this.applyEventInMemory(ev);
    this.appendJsonl(ev);

    const payload: TraceBroadcast = { type: "event", event: ev, summary: { ...summary } };
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch {
        /* listener errors must never disrupt a robot turn */
      }
    }
    return ev;
  }

  listTurns(limit = 50, robotFilter?: string): TraceTurnSummary[] {
    const filter = robotFilter?.trim().toLowerCase() || "";
    const out: TraceTurnSummary[] = [];
    for (let i = this.order.length - 1; i >= 0 && out.length < Math.max(1, limit); i--) {
      const e = this.turns.get(this.order[i]);
      if (!e) continue;
      if (
        filter &&
        e.summary.robotId.toLowerCase() !== filter &&
        e.summary.robotName.toLowerCase() !== filter
      ) {
        continue;
      }
      out.push({ ...e.summary });
    }
    return out;
  }

  getTurn(turnId: string): { summary: TraceTurnSummary; events: TraceEvent[] } | null {
    const e = this.turns.get(turnId);
    if (!e) return null;
    return {
      summary: { ...e.summary },
      events: e.events.slice(),
    };
  }

  /** Export matching trace events as NDJSON (one JSON object per line) for coding agents & CLI tools. */
  exportJsonl(filter: TraceExportFilter = {}): string {
    const lines: string[] = [];
    const kindFilter = filter.kind?.trim().toLowerCase() || "";

    const targetTurnIds = filter.turnId
      ? this.turns.has(filter.turnId)
        ? [filter.turnId]
        : []
      : this.listTurns(filter.limitTurns ?? 20, filter.robot)
          .reverse()
          .map((t) => t.turnId);

    for (const tid of targetTurnIds) {
      const entry = this.turns.get(tid);
      if (!entry) continue;
      for (const ev of entry.events) {
        if (kindFilter && ev.kind.toLowerCase() !== kindFilter) continue;
        lines.push(JSON.stringify(ev));
      }
    }
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }

  clear(): void {
    this.turns.clear();
    this.order = [];
    if (this.store) {
      try {
        this.store.clearTraceEvents();
      } catch (err) {
        console.error("[tracer] failed to clear SQLite traces:", err);
      }
    }
    if (this.jsonlPath) {
      try {
        if (fs.existsSync(this.jsonlPath)) {
          fs.writeFileSync(this.jsonlPath, "", "utf8");
        }
      } catch (err) {
        console.error("[tracer] failed to truncate JSONL trace file:", err);
      }
    }
    for (const fn of this.listeners) {
      try {
        fn({ type: "cleared" });
      } catch {
        /* ignore */
      }
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export function asTraceBus(raw: unknown): TraceBus | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Partial<TraceBus>;
  if (typeof t.emit === "function" && typeof t.listTurns === "function") {
    return raw as TraceBus;
  }
  return null;
}
