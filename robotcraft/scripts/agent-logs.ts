/**
 * CLI & Coding-Agent Log Monitor for RobotCraft (`npm run logs -- [options]`).
 *
 * Designed for both humans in a terminal and coding agents (Claude Code,
 * Antigravity, Codex, scripts) to inspect, filter, or stream agent thoughts,
 * observations, and actions:
 *
 *   npm run logs -- --last 5              # summary of last 5 turns (auto HTTP -> SQLite fallback)
 *   npm run logs -- --latest              # full timeline of the most recent turn
 *   npm run logs -- --turn <turnId>       # full timeline of a specific turn
 *   npm run logs -- --tail                # live-stream SSE events from running server
 *   npm run logs -- --tail --jsonl        # stream raw NDJSON (ideal for coding agents)
 *   npm run logs -- --latest --thoughts   # show only LLM thinking & final replies
 *   npm run logs -- --errors --json       # machine-readable error report
 *   npm run logs -- --file server/data/agent-traces.jsonl --jsonl
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../server/src/db/store.ts";
import { TraceBus } from "../server/src/agent/tracer.ts";
import type { TraceEvent, TraceTurnSummary } from "../server/src/agent/tracer.ts";

export interface CliOptions {
  url: string;
  dbPath: string | null;
  filePath: string | null;
  last: number;
  latest: boolean;
  turnId: string | null;
  robot: string | null;
  thoughtsOnly: boolean;
  errorsOnly: boolean;
  tail: boolean;
  maxEvents: number | null;
  json: boolean;
  jsonl: boolean;
  help: boolean;
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

function defaultDbPath(): string {
  return path.join(REPO_ROOT, "server", "data", "robotcraft.db");
}

function defaultJsonlPath(): string {
  return path.join(REPO_ROOT, "server", "data", "agent-traces.jsonl");
}

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    url: (process.env.ROBOTCRAFT_URL?.trim() || `http://localhost:${process.env.PORT?.trim() || "8787"}`).replace(/\/+$/, ""),
    dbPath: null,
    filePath: null,
    last: 5,
    latest: false,
    turnId: null,
    robot: null,
    thoughtsOnly: false,
    errorsOnly: false,
    tail: false,
    maxEvents: null,
    json: false,
    jsonl: false,
    help: false,
  };

  const nextVal = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`Missing value for ${flag}`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--url":
        opts.url = nextVal(i++, a).replace(/\/+$/, "");
        break;
      case "--db":
        opts.dbPath = nextVal(i++, a);
        break;
      case "--file":
        opts.filePath = nextVal(i++, a);
        break;
      case "--last": {
        const n = Number(nextVal(i++, a));
        if (!Number.isFinite(n) || n < 1) throw new Error("--last must be a positive integer");
        opts.last = Math.trunc(n);
        break;
      }
      case "--latest":
        opts.latest = true;
        break;
      case "--turn":
        opts.turnId = nextVal(i++, a);
        break;
      case "--robot":
        opts.robot = nextVal(i++, a);
        break;
      case "--thoughts":
        opts.thoughtsOnly = true;
        break;
      case "--errors":
        opts.errorsOnly = true;
        break;
      case "-f":
      case "--tail":
        opts.tail = true;
        break;
      case "--max-events": {
        const n = Number(nextVal(i++, a));
        if (!Number.isFinite(n) || n < 1) throw new Error("--max-events must be a positive integer");
        opts.maxEvents = Math.trunc(n);
        break;
      }
      case "--json":
        opts.json = true;
        break;
      case "--jsonl":
        opts.jsonl = true;
        break;
      default:
        throw new Error(`Unknown flag: ${a} (run with --help)`);
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(
    [
      "RobotCraft Agent Log Monitor (for humans & coding agents)",
      "",
      "Usage: npm run logs -- [options]",
      "",
      "Options:",
      "  --last <N>         Show last N turns (default: 5)",
      "  --latest           Show full event timeline for the most recent turn",
      "  --turn <turnId>    Show full event timeline for a specific turn",
      "  --robot <name|id>  Filter by robot name or id (e.g. Rusty, robot_1)",
      "  --thoughts         Show only LLM thinking/reasoning and replies",
      "  --errors           Show only turns or steps with errors",
      "  -f, --tail         Live-stream trace events over SSE (or JSONL file with --file)",
      "  --max-events <N>   Exit cleanly after N streamed events (useful for coding agents)",
      "  --json             Print structured JSON",
      "  --jsonl            Print NDJSON (one JSON object per line)",
      "  --url <url>        Server HTTP base URL (default: http://localhost:8787)",
      "  --db <path>        Read directly from SQLite DB offline",
      "  --file <path>      Read or tail directly from a JSONL trace file",
      "  -h, --help         Show this help message",
    ].join("\n"),
  );
}

function fmtTime(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19);
}

function fmtDuration(start: number, end?: number): string {
  if (!end) return "running";
  const ms = Math.max(0, end - start);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function eventMatchesFilter(ev: TraceEvent, opts: CliOptions): boolean {
  if (opts.robot) {
    const r = opts.robot.trim().toLowerCase();
    const d = ev.data;
    const rid = String(d.robotId ?? "").toLowerCase();
    const rname = String(d.robotName ?? "").toLowerCase();
    if ((rid || rname) && rid !== r && rname !== r) return false;
  }
  if (opts.thoughtsOnly) {
    if (ev.kind !== "llm_round" && ev.kind !== "turn_end" && ev.kind !== "turn_start") return false;
  }
  if (opts.errorsOnly) {
    const d = ev.data;
    const isErr =
      (ev.kind === "atomic_step" && d.ok === false) ||
      (ev.kind === "turn_end" && Boolean(d.error));
    if (!isErr) return false;
  }
  return true;
}

export function formatEventLine(ev: TraceEvent): string {
  const t = fmtTime(ev.ts);
  const d = ev.data;
  switch (ev.kind) {
    case "turn_start":
      return `[${t}] START ${d.robotName ?? d.robotId} (${d.model ?? d.brain}): "${d.prompt}"`;
    case "llm_round": {
      const lines: string[] = [];
      const calls = Array.isArray(d.toolCalls) ? d.toolCalls : [];
      const callNames = calls.map((c: any) => `${c.name}(${JSON.stringify(c.args ?? {})})`).join(", ");
      const who = d.depth && Number(d.depth) > 0 ? `${d.robotName} [delegated]` : String(d.robotName ?? "");
      lines.push(
        `[${t}] LLM #${d.round}${who ? ` (${who})` : ""} ${d.durationMs ?? 0}ms stop=${d.stopReason ?? ""}${callNames ? ` -> ${callNames}` : ""}`,
      );
      if (typeof d.thinking === "string" && d.thinking.trim()) {
        lines.push(`  THINK: ${d.thinking.trim().replace(/\n/g, "\n         ")}`);
      }
      if (typeof d.text === "string" && d.text.trim()) {
        lines.push(`  TEXT:  ${d.text.trim()}`);
      }
      return lines.join("\n");
    }
    case "observation":
      return `[${t}] OBSERVE (${d.robotName ?? d.robotId}, r=${d.radius ?? "?"}):\n${String(d.output ?? "")}`;
    case "atomic_step": {
      const mark = d.ok ? "OK" : "FAIL";
      const chat = typeof d.chat === "string" ? ` [chat: "${d.chat}"]` : "";
      return `[${t}] STEP [${mark}] ${d.robotName ?? d.robotId} ${d.tool}: ${d.summary}${chat}`;
    }
    case "turn_end":
      return `[${t}] END actions=${d.actionsUsed ?? 0}${d.error ? ` ERROR=${d.error}` : ""} reply="${d.reply ?? ""}"`;
    default:
      return `[${t}] ${ev.kind.toUpperCase()} ${JSON.stringify(d)}`;
  }
}

function formatSummaryLine(s: TraceTurnSummary): string {
  const dur = fmtDuration(s.startedAt, s.endedAt);
  const tok = s.inputTokens + s.outputTokens;
  const status = s.status.toUpperCase().padEnd(7);
  const err = s.error ? ` err=${s.error}` : "";
  return `${s.turnId}  ${status}  ${(s.robotName || s.robotId).padEnd(6)}  rnd=${s.llmRounds} act=${s.actionsUsed} tok=${tok} ${dur}  "${s.prompt}"${err}`;
}

async function tryFetchJson<T>(url: string, timeoutMs = 1500): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function readJsonlEvents(filePath: string): TraceEvent[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out: TraceEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as TraceEvent;
      if (parsed && typeof parsed.turnId === "string" && typeof parsed.kind === "string") {
        out.push(parsed);
      }
    } catch {
      /* ignore malformed line */
    }
  }
  return out;
}

function loadOfflineBus(dbPath: string): TraceBus | null {
  if (!fs.existsSync(dbPath)) return null;
  const store = new Store(dbPath);
  const bus = new TraceBus({ store });
  store.close();
  return bus;
}

async function runTailSse(opts: CliOptions): Promise<void> {
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());

  let count = 0;
  try {
    const res = await fetch(`${opts.url}/api/traces/stream`, { signal: ac.signal });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} from ${opts.url}/api/traces/stream`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const jsonText = line.slice(5).trim();
        if (!jsonText) continue;
        let payload: { type?: string; event?: TraceEvent };
        try {
          payload = JSON.parse(jsonText);
        } catch {
          continue;
        }
        if (payload.type === "event" && payload.event) {
          if (opts.turnId && payload.event.turnId !== opts.turnId) continue;
          if (!eventMatchesFilter(payload.event, opts)) continue;
          console.log(opts.jsonl || opts.json ? JSON.stringify(payload.event) : formatEventLine(payload.event));
          count++;
          if (opts.maxEvents !== null && count >= opts.maxEvents) {
            ac.abort();
            return;
          }
        }
      }
    }
  } catch (err) {
    if (ac.signal.aborted) return;
    throw err;
  }
}

async function runTailFile(filePath: string, opts: CliOptions): Promise<void> {
  let offset = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  let remainder = "";
  let count = 0;
  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });

  while (running) {
    if (fs.existsSync(filePath)) {
      const size = fs.statSync(filePath).size;
      if (size < offset) {
        offset = 0; // file was truncated/cleared
        remainder = "";
      }
      if (size > offset) {
        const fd = fs.openSync(filePath, "r");
        try {
          const buf = Buffer.alloc(size - offset);
          fs.readSync(fd, buf, 0, buf.length, offset);
          offset = size;
          const combined = remainder + buf.toString("utf8");
          const parts = combined.split(/\r?\n/);
          remainder = parts.pop() ?? "";
          for (const line of parts) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const ev = JSON.parse(trimmed) as TraceEvent;
              if (opts.turnId && ev.turnId !== opts.turnId) continue;
              if (!eventMatchesFilter(ev, opts)) continue;
              console.log(opts.jsonl || opts.json ? JSON.stringify(ev) : formatEventLine(ev));
              count++;
              if (opts.maxEvents !== null && count >= opts.maxEvents) return;
            } catch {
              /* skip malformed */
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  // 1. Live streaming mode (--tail)
  if (opts.tail) {
    if (opts.filePath) {
      await runTailFile(opts.filePath, opts);
      return;
    }
    await runTailSse(opts);
    return;
  }

  // 2. Direct JSONL file inspection (--file)
  if (opts.filePath) {
    const all = readJsonlEvents(opts.filePath).filter((ev) => {
      if (opts.turnId && ev.turnId !== opts.turnId) return false;
      return eventMatchesFilter(ev, opts);
    });
    if (opts.jsonl) {
      for (const ev of all) console.log(JSON.stringify(ev));
    } else if (opts.json) {
      console.log(JSON.stringify(all, null, 2));
    } else if (all.length === 0) {
      console.log(`No matching trace events in ${opts.filePath}.`);
    } else {
      for (const ev of all) console.log(formatEventLine(ev));
    }
    return;
  }

  // 3. Query live HTTP server first (unless --db explicitly given), fall back to offline SQLite/JSONL
  let turns: TraceTurnSummary[] = [];
  let fetchTurnDetail: (tid: string) => Promise<{ summary: TraceTurnSummary; events: TraceEvent[] } | null>;
  let sourceLabel = "";

  const liveList = opts.dbPath
    ? null
    : await tryFetchJson<{ turns: TraceTurnSummary[] }>(
        `${opts.url}/api/traces?limit=${opts.last}${opts.robot ? `&robot=${encodeURIComponent(opts.robot)}` : ""}`,
      );

  if (liveList) {
    sourceLabel = opts.url;
    turns = liveList.turns;
    fetchTurnDetail = async (tid) =>
      tryFetchJson<{ summary: TraceTurnSummary; events: TraceEvent[] }>(
        `${opts.url}/api/traces/${encodeURIComponent(tid)}`,
      );
  } else {
    const db = opts.dbPath ?? defaultDbPath();
    const bus = loadOfflineBus(db);
    if (bus) {
      sourceLabel = db;
      turns = bus.listTurns(opts.last, opts.robot ?? undefined);
      fetchTurnDetail = async (tid) => bus.getTurn(tid);
    } else {
      const fallbackJsonl = defaultJsonlPath();
      const events = readJsonlEvents(fallbackJsonl).filter((ev) => eventMatchesFilter(ev, opts));
      if (events.length === 0) {
        console.log("No trace logs found (server not running and no local SQLite/JSONL traces yet).");
        return;
      }
      if (opts.jsonl) {
        for (const ev of events) console.log(JSON.stringify(ev));
      } else if (opts.json) {
        console.log(JSON.stringify(events, null, 2));
      } else {
        for (const ev of events) console.log(formatEventLine(ev));
      }
      return;
    }
  }

  if (opts.errorsOnly) {
    turns = turns.filter((t) => t.status === "error" || t.hasErrors);
  }

  // Detailed single-turn mode (--turn or --latest)
  const targetTurnId = opts.turnId ?? (opts.latest ? turns[0]?.turnId ?? null : null);
  if (targetTurnId) {
    const detail = await fetchTurnDetail(targetTurnId);
    if (!detail) {
      console.error(`Turn "${targetTurnId}" not found (source: ${sourceLabel}).`);
      process.exitCode = 1;
      return;
    }
    const filtered = detail.events.filter((ev) => eventMatchesFilter(ev, opts));
    if (opts.jsonl) {
      for (const ev of filtered) console.log(JSON.stringify(ev));
    } else if (opts.json) {
      console.log(JSON.stringify({ summary: detail.summary, events: filtered }, null, 2));
    } else {
      console.log(formatSummaryLine(detail.summary));
      console.log("-".repeat(72));
      for (const ev of filtered) console.log(formatEventLine(ev));
    }
    return;
  }

  // Multi-turn summary list mode
  if (opts.jsonl) {
    for (const s of turns) console.log(JSON.stringify(s));
  } else if (opts.json) {
    console.log(JSON.stringify({ source: sourceLabel, turns }, null, 2));
  } else if (turns.length === 0) {
    console.log(`No turns logged yet (source: ${sourceLabel}).`);
  } else {
    for (const s of turns) console.log(formatSummaryLine(s));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[agent-logs]", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
