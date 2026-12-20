/**
 * SQLite persistence via Node's built-in `node:sqlite` (no native addon needed).
 * Holds the world snapshot, turn accounting rows, and the event log.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlayerInfo, RobotInfo, SaveData } from "shared";
import type { EventRow, TurnRow } from "../contracts.ts";
import { SCHEMA_STATEMENTS } from "./schema.ts";

type SaveRow = {
  seed: number;
  sx: number;
  sy: number;
  sz: number;
  rev: number;
  blocks: Uint8Array;
  robots: string;
  player: string;
};

function safeJsonParse<T>(text: unknown, fallback: T): T {
  if (typeof text !== "string") return fallback;
  try {
    const parsed = JSON.parse(text);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isRobotInfo(v: unknown): v is RobotInfo {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.name === "string" &&
    typeof r.color === "string" &&
    isFiniteNumber(r.x) &&
    isFiniteNumber(r.y) &&
    isFiniteNumber(r.z) &&
    typeof r.facing === "string" &&
    !!r.inventory &&
    typeof r.inventory === "object"
  );
}

function isPlayerInfo(v: unknown): v is PlayerInfo {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.name === "string" &&
    isFiniteNumber(p.x) &&
    isFiniteNumber(p.y) &&
    isFiniteNumber(p.z) &&
    isFiniteNumber(p.yaw) &&
    isFiniteNumber(p.pitch) &&
    !!p.inventory &&
    typeof p.inventory === "object"
  );
}

function toInt(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function toBlobCopy(v: unknown): Uint8Array | null {
  if (v instanceof Uint8Array) return new Uint8Array(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v)) {
    return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  }
  return null;
}

export interface AgentTraceRow {
  id: number;
  turnId: string;
  ts: number;
  kind: string;
  payload: string;
}

export class Store {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      // WAL keeps periodic saves fast and crash-safe; busy_timeout avoids transient lock errors.
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // In-memory databases and some filesystems don't support WAL; not fatal.
    }
    for (const sql of SCHEMA_STATEMENTS) this.db.exec(sql);
  }

  /** Load the persisted world snapshot (row id = 1), or null if none / unreadable. */
  loadSave(): SaveData | null {
    const row = this.db
      .prepare("SELECT seed, sx, sy, sz, rev, blocks, robots, player FROM saves WHERE id = 1")
      .get() as SaveRow | undefined;
    if (!row) return null;

    const seed = Number.isFinite(Number(row.seed)) ? Number(row.seed) : 0;
    const sx = toInt(row.sx);
    const sy = toInt(row.sy);
    const sz = toInt(row.sz);
    const rev = toInt(row.rev);
    if (sx <= 0 || sy <= 0 || sz <= 0) {
      console.warn("[store] ignoring save row with invalid dimensions");
      return null;
    }

    const blocks = toBlobCopy(row.blocks);
    if (!blocks || blocks.length !== sx * sy * sz) {
      console.warn(
        `[store] ignoring save row with invalid block data (expected ${sx * sy * sz} bytes, got ${blocks ? blocks.length : "none"})`,
      );
      return null;
    }

    const rawRobots = safeJsonParse<unknown>(row.robots, null);
    if (!Array.isArray(rawRobots)) {
      console.warn("[store] ignoring save row with invalid robots JSON");
      return null;
    }
    const robots = rawRobots.filter(isRobotInfo);
    if (robots.length !== rawRobots.length) {
      console.warn(
        `[store] dropped ${rawRobots.length - robots.length} malformed robot entr${rawRobots.length - robots.length === 1 ? "y" : "ies"} from save`,
      );
    }

    const rawPlayer = safeJsonParse<unknown>(row.player, null);
    if (!isPlayerInfo(rawPlayer)) {
      console.warn("[store] ignoring save row with invalid player JSON");
      return null;
    }
    const player: PlayerInfo = {
      name: rawPlayer.name,
      x: rawPlayer.x,
      y: rawPlayer.y,
      z: rawPlayer.z,
      yaw: rawPlayer.yaw,
      pitch: rawPlayer.pitch,
      inventory: { ...(rawPlayer.inventory ?? {}) },
    };

    return {
      seed,
      size: { x: sx, y: sy, z: sz },
      rev,
      blocks,
      robots: robots.map((r) => ({ ...r, inventory: { ...(r.inventory ?? {}) } })),
      player,
    };
  }

  /** Persist the world snapshot (single row, id = 1). */
  saveWorld(data: SaveData): void {
    const now = new Date().toISOString();
    const blocks = data.blocks instanceof Uint8Array ? data.blocks : new Uint8Array(0);
    const robots = JSON.stringify(Array.isArray(data.robots) ? data.robots : []);
    const player = JSON.stringify(data.player ?? {});
    this.db
      .prepare(
        `INSERT OR REPLACE INTO saves (id, seed, sx, sy, sz, rev, blocks, robots, player, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        toInt(data.seed),
        toInt(data.size?.x),
        toInt(data.size?.y),
        toInt(data.size?.z),
        toInt(data.rev),
        blocks,
        robots,
        player,
        now,
      );
  }

  /** Insert or replace a turn accounting row. */
  insertTurn(t: TurnRow): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turns
           (id, robot_id, prompt, reply, actions_used, error, input_tokens, output_tokens, cache_read_tokens, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        String(t.id),
        String(t.robotId ?? ""),
        String(t.prompt ?? ""),
        String(t.reply ?? ""),
        toInt(t.actionsUsed),
        t.error == null ? null : String(t.error),
        toInt(t.inputTokens),
        toInt(t.outputTokens),
        toInt(t.cacheReadTokens),
        String(t.startedAt ?? now),
        String(t.endedAt ?? now),
      );
  }

  /** Insert event rows atomically (one transaction; rolls back on error). */
  insertEvents(events: EventRow[]): void {
    if (!events || events.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO events (turn_id, seq, actor, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const createdAt = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      for (const e of events) {
        stmt.run(
          e.turnId == null ? null : String(e.turnId),
          toInt(e.seq),
          String(e.actor ?? ""),
          String(e.kind ?? ""),
          typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload ?? {}),
          createdAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failures */
      }
      throw err;
    }
  }

  /** Number of turns whose started_at is at or after the given ISO timestamp. */
  countTurnsSince(iso: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM turns WHERE started_at IS NOT NULL AND started_at >= ?")
      .get(String(iso)) as { count?: number | bigint } | undefined;
    const raw = row?.count;
    if (typeof raw === "bigint") return Number(raw);
    return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  }

  /** Append one structured agent trace event and return its row id. */
  insertTraceEvent(turnId: string, ts: number, kind: string, payload: string): number {
    const info = this.db
      .prepare("INSERT INTO agent_traces (turn_id, ts, kind, payload) VALUES (?, ?, ?, ?)")
      .run(String(turnId), toInt(ts), String(kind), String(payload));
    return typeof info.lastInsertRowid === "bigint"
      ? Number(info.lastInsertRowid)
      : Number(info.lastInsertRowid ?? 0);
  }

  /** Load all trace events for the most recent `maxTurns` turns, ordered by id ASC. */
  loadRecentTraceEvents(maxTurns = 50): AgentTraceRow[] {
    const turnRows = this.db
      .prepare(
        `SELECT turn_id
         FROM agent_traces
         GROUP BY turn_id
         ORDER BY MAX(id) DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.trunc(maxTurns))) as Array<{ turn_id?: unknown }>;
    if (turnRows.length === 0) return [];
    const ids = turnRows.map((r) => String(r.turn_id ?? "")).filter(Boolean);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT id, turn_id, ts, kind, payload
         FROM agent_traces
         WHERE turn_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: toInt(r.id),
      turnId: String(r.turn_id ?? ""),
      ts: toInt(r.ts),
      kind: String(r.kind ?? ""),
      payload: String(r.payload ?? "{}"),
    }));
  }

  /** Clear all stored agent trace rows. */
  clearTraceEvents(): void {
    this.db.exec("DELETE FROM agent_traces");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch (err) {
      console.error("[store] error closing database:", err);
    }
  }
}
