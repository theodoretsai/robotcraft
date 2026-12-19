# Agent Logger Dashboard & Coding-Agent Log Monitor

RobotCraft includes a lightweight, real-time observability layer for inspecting what every robot is thinking, observing, and doing—both in **Chrome** (as a simple dark-mode dashboard) and from **coding agents / terminals** (via HTTP JSON/NDJSON/SSE, append-only JSONL files, and `npm run logs`).

---

## 1. Chrome Dashboard

When the RobotCraft server is running (`npm run dev` or `npm run dev:fake`), open:

- **Dashboard:** `http://localhost:8787/dashboard` (aliases: `/`, `/logger`)
- **Game client:** `http://localhost:5173`

What it shows live (over SSE) and historically (hydrated from SQLite `agent_traces`):
- **Turn list (sidebar):** addressed robot, prompt snippet, live status (`running` / `done` / `error`), LLM rounds, actions used, tokens, and elapsed duration.
- **Model Reasoning / Thinking:** adaptive thinking blocks returned by Claude (including `[redacted thinking]` markers), tool calls chosen, latency, stop reason, and token counts per round.
- **Delegated Teammate Activity (`ask_robot`):** nested teammate LLM rounds and observations appear inline inside the parent turn with a `DELEGATED` badge so multi-robot turns stay in one timeline.
- **Observations:** initial surroundings and every `observe` call rendered in fixed-width monospace ASCII.
- **World Actions & Chat:** in-character `say` / `ask_robot` speech bubbles plus collapsible grouped atomic steps (with open/closed panels preserved across live updates).
- **Controls:** filter pills (`All`, `Thinking`, `Observations`, `Actions`, `Errors`), instant text search, `Auto-follow`, `JSONL ↗` export, and `Clear`.

---

## 2. Monitoring Logs from Coding Agents & Scripts

Coding agents (Claude Code, Antigravity, Cursor, Codex, CI scripts) can monitor agent activity without opening a browser using any of three interfaces:

### A. CLI Tool (`npm run logs`)

Works **online** against the running server (HTTP/SSE) and automatically falls back **offline** to SQLite (`server/data/robotcraft.db`) or JSONL (`server/data/agent-traces.jsonl`):

```bash
cd robotcraft

# Summary of the last 5 turns
npm run logs -- --last 5

# Full timeline (thoughts, observations, steps) of the most recent turn
npm run logs -- --latest

# Show only model reasoning/thinking and final replies
npm run logs -- --latest --thoughts

# Filter by robot or errors in machine-readable JSON / NDJSON
npm run logs -- --robot Rusty --json
npm run logs -- --errors --jsonl

# Live-stream events over SSE (exit cleanly after 20 events for non-interactive agents)
npm run logs -- --tail --jsonl --max-events 20

# Read or tail the JSONL trace file directly
npm run logs -- --file server/data/agent-traces.jsonl --jsonl
npm run logs -- --file server/data/agent-traces.jsonl --tail --max-events 10
```

### B. HTTP JSON / NDJSON / SSE Endpoints

Served on the same port as the WebSocket gateway (default `8787`):

| Endpoint | Format | Description |
|---|---|---|
| `GET /dashboard` | `text/html` | Self-contained Chrome Agent Logger UI |
| `GET /api/traces?limit=50&robot=Rusty` | `application/json` | Recent turn summaries, active brain/model, and `jsonlPath` |
| `GET /api/traces/:turnId` | `application/json` | Full ordered trace event timeline for a single turn |
| `GET /api/traces/export.jsonl?limit=25&turn=&robot=&kind=` | `application/x-ndjson` | Filterable NDJSON export for `curl`, `jq`, and coding agents |
| `GET /api/traces/stream` | `text/event-stream` | Live SSE stream of `{ type: "event", event, summary }` and `{ type: "cleared" }` |
| `POST /api/traces/clear` | `application/json` | Clears in-memory, SQLite, and JSONL trace logs |

### C. Append-Only JSONL File (`TRACE_LOG_PATH`)

By default, every trace event is also appended as one JSON line to `server/data/agent-traces.jsonl` (relative to `server/`), so coding agents can inspect it directly with `tail -f`, `rg`, or file-reading tools.

- Override path: `TRACE_LOG_PATH=/path/to/traces.jsonl npm run dev`
- Disable file output: `TRACE_LOG_PATH=off npm run dev`
