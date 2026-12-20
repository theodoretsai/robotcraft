/**
 * Self-contained HTML/CSS/JS Chrome dashboard for inspecting what RobotCraft
 * agents are thinking, observing, and doing in real time.
 *
 * Served directly by the RobotCraft server at `http://localhost:<port>/dashboard`.
 * Zero external dependencies — loads instantaneously offline in Chrome.
 */

export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>RobotCraft — Agent Logger</title>
<style>
  :root {
    --bg: #0b0e14;
    --panel: #111622;
    --card: #161d2c;
    --card-hover: #1c2538;
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.14);
    --text: #e6ecf5;
    --muted: #8b98ae;
    --dim: #5e6a80;
    --think: #a78bfa;
    --think-bg: rgba(167, 139, 250, 0.09);
    --view: #38bdf8;
    --view-bg: rgba(56, 189, 248, 0.08);
    --ok: #34d399;
    --ok-bg: rgba(52, 211, 153, 0.09);
    --err: #f87171;
    --err-bg: rgba(248, 113, 113, 0.10);
    --warn: #f59e0b;
    --chat: #4ade80;
    --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }

  .app {
    display: grid;
    grid-template-rows: 52px 1fr;
    height: 100vh;
    overflow: hidden;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 18px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 650;
    font-size: 14px;
    letter-spacing: -0.01em;
    min-width: 0;
  }
  .brand-mark {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    background: linear-gradient(135deg, #6366f1, #38bdf8);
    display: grid;
    place-items: center;
    font-size: 13px;
    color: #fff;
    flex-shrink: 0;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: rgba(255,255,255,0.06);
    color: var(--muted);
    border: 1px solid var(--border);
    white-space: nowrap;
  }
  .badge.live { color: var(--ok); background: var(--ok-bg); border-color: rgba(52,211,153,0.25); }
  .badge.offline { color: var(--err); background: var(--err-bg); border-color: rgba(248,113,113,0.25); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .pulse { animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.8); }
  }

  .topbar-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .search {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 7px;
    padding: 5px 10px;
    font-size: 12px;
    width: 200px;
    outline: none;
  }
  .search:focus { border-color: var(--view); }
  .btn {
    background: rgba(255,255,255,0.05);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 7px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    text-decoration: none;
    white-space: nowrap;
  }
  .btn:hover { background: rgba(255,255,255,0.09); border-color: var(--border-strong); }
  .btn.active { background: rgba(56,189,248,0.14); border-color: rgba(56,189,248,0.4); color: #bae6fd; }
  .btn.danger:hover { background: var(--err-bg); border-color: rgba(248,113,113,0.4); color: var(--err); }

  .main {
    display: grid;
    grid-template-columns: 310px 1fr;
    min-height: 0;
  }

  .sidebar {
    background: var(--panel);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .sidebar-head {
    padding: 10px 14px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--dim);
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
  }
  .turn-list {
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .turn-item {
    padding: 10px 11px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: rgba(255,255,255,0.02);
    cursor: pointer;
    transition: background 0.12s, border-color 0.12s;
  }
  .turn-item:hover { background: var(--card); border-color: var(--border); }
  .turn-item.selected { background: var(--card-hover); border-color: rgba(56,189,248,0.45); }
  .turn-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 4px;
  }
  .robot-tag {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    font-size: 12px;
  }
  .robot-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .turn-prompt {
    color: var(--text);
    font-size: 12.5px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin-bottom: 6px;
  }
  .turn-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 11px;
    color: var(--muted);
    font-family: var(--mono);
  }
  .status-pill {
    font-size: 10px;
    font-weight: 650;
    padding: 1px 6px;
    border-radius: 999px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .status-pill.running { color: var(--view); background: var(--view-bg); }
  .status-pill.done { color: var(--ok); background: var(--ok-bg); }
  .status-pill.error { color: var(--err); background: var(--err-bg); }

  .detail {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }
  .detail-header {
    padding: 14px 20px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .detail-prompt {
    font-size: 15px;
    font-weight: 600;
    margin: 6px 0 8px;
    color: #fff;
  }
  .detail-reply {
    padding: 8px 11px;
    border-radius: 8px;
    background: var(--ok-bg);
    border: 1px solid rgba(52,211,153,0.22);
    color: #d1fae5;
    font-size: 12.5px;
    margin-top: 8px;
  }
  .detail-reply.err {
    background: var(--err-bg);
    border-color: rgba(248,113,113,0.3);
    color: #fecaca;
  }
  .stats-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .chip {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    background: rgba(255,255,255,0.04);
    border: 1px solid var(--border);
    padding: 2px 7px;
    border-radius: 6px;
  }
  .delegated-tag {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 5px;
    background: rgba(245,158,11,0.18);
    color: #fde68a;
    border: 1px solid rgba(245,158,11,0.35);
    letter-spacing: 0.04em;
  }

  .filters {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 20px;
    border-bottom: 1px solid var(--border);
    background: rgba(17,22,34,0.6);
  }
  .filter-pill {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--muted);
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .filter-pill:hover { color: var(--text); border-color: var(--border-strong); }
  .filter-pill.active { background: rgba(255,255,255,0.1); color: #fff; border-color: rgba(255,255,255,0.25); }

  .timeline {
    flex: 1;
    overflow-y: auto;
    padding: 16px 20px 40px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .empty {
    margin: auto;
    text-align: center;
    color: var(--muted);
    max-width: 400px;
  }
  .empty h2 { font-size: 15px; color: var(--text); margin: 0 0 6px; }

  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-left: 3px solid var(--dim);
    border-radius: 9px;
    overflow: hidden;
  }
  .card.think { border-left-color: var(--think); }
  .card.view { border-left-color: var(--view); }
  .card.steps { border-left-color: var(--ok); }
  .card.chat { border-left-color: var(--chat); }
  .card.digest { border-left-color: #64748b; }

  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    background: rgba(255,255,255,0.02);
    border-bottom: 1px solid rgba(255,255,255,0.04);
    font-size: 12px;
    font-weight: 600;
  }
  .card-head-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .card-time { font-family: var(--mono); font-size: 11px; color: var(--dim); font-weight: 400; flex-shrink: 0; }
  .card-body { padding: 10px 12px; }

  .thought-box {
    background: var(--think-bg);
    border: 1px solid rgba(167,139,250,0.22);
    border-radius: 7px;
    padding: 9px 11px;
    color: #ede9fe;
    white-space: pre-wrap;
    font-size: 12.5px;
    line-height: 1.55;
    max-height: 360px;
    overflow-y: auto;
    margin-bottom: 8px;
  }
  .thought-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--think);
    margin-bottom: 4px;
  }

  .pre-map {
    margin: 0;
    padding: 10px 12px;
    background: #0a0d13;
    border: 1px solid rgba(56,189,248,0.18);
    border-radius: 7px;
    font-family: var(--mono);
    font-size: 11.5px;
    line-height: 1.42;
    color: #dbeafe;
    overflow-x: auto;
    max-height: 420px;
    overflow-y: auto;
    white-space: pre;
  }

  .tool-call-list { display: flex; flex-direction: column; gap: 6px; }
  .tool-call-item {
    background: rgba(0,0,0,0.24);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 9px;
    font-family: var(--mono);
    font-size: 11.5px;
  }
  .tool-name { color: #fcd34d; font-weight: 600; }
  .tool-args { color: #cbd5e1; word-break: break-word; }

  details > summary {
    cursor: pointer;
    user-select: none;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  details > summary::-webkit-details-marker { display: none; }
  details > summary::before {
    content: "▸";
    display: inline-block;
    margin-right: 6px;
    color: var(--muted);
    transition: transform 0.12s;
  }
  details[open] > summary::before { transform: rotate(90deg); }

  .step-table {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 320px;
    overflow-y: auto;
  }
  .step-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-family: var(--mono);
    font-size: 11.5px;
    padding: 3px 6px;
    border-radius: 4px;
    background: rgba(255,255,255,0.02);
  }
  .step-line.fail { background: var(--err-bg); color: #fecaca; }
  .step-ok { color: var(--ok); }
  .step-fail { color: var(--err); }

  .speech-bubble {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 7px;
    background: rgba(74, 222, 128, 0.08);
    border: 1px solid rgba(74, 222, 128, 0.2);
    font-size: 12.5px;
  }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark">🤖</div>
      <span>RobotCraft · Agent Logger</span>
      <span id="connBadge" class="badge"><span class="dot"></span>Connecting…</span>
      <span id="modelBadge" class="badge" style="display:none"></span>
    </div>
    <div class="topbar-right">
      <input id="searchInput" class="search" type="search" placeholder="Search thoughts, maps, tools…" />
      <button id="followBtn" class="btn active" title="Auto-select newest turn">Auto-follow</button>
      <a class="btn" href="/api/traces/export.jsonl" target="_blank" rel="noreferrer" title="Download or view NDJSON trace log">JSONL ↗</a>
      <button id="clearBtn" class="btn danger" title="Clear logged traces">Clear</button>
      <a class="btn" href="http://localhost:5173" target="_blank" rel="noreferrer">Open Game ↗</a>
    </div>
  </header>

  <div class="main">
    <aside class="sidebar">
      <div class="sidebar-head">
        <span>Turns</span>
        <span id="turnCount">0</span>
      </div>
      <div id="turnList" class="turn-list"></div>
    </aside>

    <section class="detail">
      <div id="detailHeader" class="detail-header" style="display:none"></div>
      <div id="filterBar" class="filters" style="display:none">
        <button class="filter-pill active" data-filter="all">All</button>
        <button class="filter-pill" data-filter="thinking">Thinking</button>
        <button class="filter-pill" data-filter="views">Observations</button>
        <button class="filter-pill" data-filter="steps">Actions</button>
        <button class="filter-pill" data-filter="errors">Errors</button>
      </div>
      <div id="timeline" class="timeline">
        <div class="empty">
          <h2>Waiting for agent activity</h2>
          <p>Prompt Rusty, Bolt, or Pip in RobotCraft (<a href="http://localhost:5173" target="_blank" style="color:#38bdf8">localhost:5173</a>) to watch what the robots think, observe, and do live.</p>
          <p style="font-size:11.5px;color:var(--dim);font-family:var(--mono)">CLI / Coding Agents: npm run logs -- --tail</p>
        </div>
      </div>
    </section>
  </div>
</div>

<script>
(() => {
  const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
  const state = {
    turns: new Map(),
    turnOrder: [],
    events: new Map(),
    fetchedTurns: new Set(),
    openDetails: new Set(),
    selectedTurnId: null,
    autoFollow: true,
    filter: "all",
    search: "",
  };

  const els = {
    connBadge: document.getElementById("connBadge"),
    modelBadge: document.getElementById("modelBadge"),
    turnCount: document.getElementById("turnCount"),
    turnList: document.getElementById("turnList"),
    detailHeader: document.getElementById("detailHeader"),
    filterBar: document.getElementById("filterBar"),
    timeline: document.getElementById("timeline"),
    searchInput: document.getElementById("searchInput"),
    followBtn: document.getElementById("followBtn"),
    clearBtn: document.getElementById("clearBtn"),
  };

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeColor(c, fallback = "#ff8c42") {
    return typeof c === "string" && HEX_RE.test(c.trim()) ? c.trim() : fallback;
  }

  function fmtTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function fmtMs(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
    return ms < 1000 ? ms + "ms" : (ms / 1000).toFixed(1) + "s";
  }

  function upsertSummary(summary) {
    const existed = state.turns.has(summary.turnId);
    state.turns.set(summary.turnId, summary);
    if (!existed) {
      state.turnOrder = [summary.turnId, ...state.turnOrder.filter((id) => id !== summary.turnId)];
    }
    if (summary.model || summary.brain) {
      els.modelBadge.style.display = "inline-flex";
      els.modelBadge.textContent = summary.brain && summary.model
        ? summary.brain + " · " + summary.model
        : (summary.model || summary.brain);
    }
  }

  /** Merge events cleanly by id so live SSE events are never overwritten by an in-flight fetch. */
  function mergeEvents(turnId, incoming) {
    const byId = new Map();
    for (const ev of state.events.get(turnId) || []) byId.set(ev.id, ev);
    for (const ev of incoming || []) byId.set(ev.id, ev);
    const merged = Array.from(byId.values()).sort((a, b) => a.id - b.id);
    state.events.set(turnId, merged);
  }

  function renderSidebar() {
    els.turnCount.textContent = String(state.turnOrder.length);
    if (state.turnOrder.length === 0) {
      els.turnList.innerHTML = '<div style="padding:16px;color:var(--dim);text-align:center">No turns logged yet.</div>';
      return;
    }
    els.turnList.innerHTML = state.turnOrder.map((id) => {
      const s = state.turns.get(id);
      if (!s) return "";
      const sel = id === state.selectedTurnId ? " selected" : "";
      const dur = s.endedAt ? fmtMs(s.endedAt - s.startedAt) : "live";
      const pill = '<span class="status-pill ' + esc(s.status) + '">' + (s.status === "running" ? "● running" : esc(s.status)) + '</span>';
      return (
        '<div class="turn-item' + sel + '" data-turn="' + esc(id) + '">' +
          '<div class="turn-row">' +
            '<span class="robot-tag"><span class="robot-dot" style="background:' + safeColor(s.robotColor) + '"></span>' + esc(s.robotName || s.robotId) + '</span>' +
            pill +
          '</div>' +
          '<div class="turn-prompt">' + esc(s.prompt || "(no prompt)") + '</div>' +
          '<div class="turn-meta">' +
            '<span>' + s.llmRounds + ' rnd</span>' +
            '<span>' + s.actionsUsed + ' act</span>' +
            '<span>' + (s.inputTokens + s.outputTokens) + ' tok</span>' +
            '<span>' + esc(dur) + '</span>' +
          '</div>' +
        '</div>'
      );
    }).join("");
  }

  function matchesFilter(kind, hasErr) {
    if (state.filter === "all") return true;
    if (state.filter === "thinking") return kind === "llm_round" || kind === "turn_start";
    if (state.filter === "views") return kind === "observation" || kind === "turn_start";
    if (state.filter === "steps") return kind === "atomic_group" || kind === "speech";
    if (state.filter === "errors") return hasErr;
    return true;
  }

  function matchesSearch(rawText) {
    const q = state.search.trim().toLowerCase();
    if (!q) return true;
    return String(rawText || "").toLowerCase().includes(q);
  }

  function isDetailsOpen(key, defaultOpen) {
    if (state.openDetails.has(key)) return true;
    return Boolean(defaultOpen);
  }

  function renderDetail() {
    const id = state.selectedTurnId;
    const s = id ? state.turns.get(id) : null;
    if (!s) {
      els.detailHeader.style.display = "none";
      els.filterBar.style.display = "none";
      els.timeline.innerHTML =
        '<div class="empty"><h2>Waiting for agent activity</h2>' +
        '<p>Prompt Rusty, Bolt, or Pip in RobotCraft (<a href="http://localhost:5173" target="_blank" style="color:#38bdf8">localhost:5173</a>) to watch what the robots think, observe, and do live.</p>' +
        '<p style="font-size:11.5px;color:var(--dim);font-family:var(--mono)">CLI / Coding Agents: npm run logs -- --tail</p></div>';
      return;
    }

    const prevScroll = els.timeline.scrollTop;
    els.detailHeader.style.display = "block";
    els.filterBar.style.display = "flex";

    const dur = s.endedAt ? fmtMs(s.endedAt - s.startedAt) : "running…";
    let replyHtml = "";
    if (s.reply) {
      replyHtml = '<div class="detail-reply' + (s.error ? " err" : "") + '"><strong>' + esc(s.robotName) + ':</strong> ' + esc(s.reply) + (s.error ? ' <span class="chip" style="color:var(--err);margin-left:6px">' + esc(s.error) + '</span>' : '') + '</div>';
    }

    els.detailHeader.innerHTML =
      '<div class="turn-row">' +
        '<span class="robot-tag" style="font-size:13px"><span class="robot-dot" style="background:' + safeColor(s.robotColor) + '"></span>' + esc(s.robotName) + ' <span style="color:var(--dim);font-weight:400">(' + esc(s.robotId) + ')</span></span>' +
        '<span class="status-pill ' + esc(s.status) + '">' + esc(s.status) + '</span>' +
      '</div>' +
      '<div class="detail-prompt">“' + esc(s.prompt) + '”</div>' +
      '<div class="stats-row">' +
        '<span class="chip">' + esc(s.model || s.brain || "unknown") + '</span>' +
        '<span class="chip">rounds: ' + s.llmRounds + '</span>' +
        '<span class="chip">actions: ' + s.actionsUsed + '</span>' +
        '<span class="chip">tokens: ' + s.inputTokens + ' in / ' + s.outputTokens + ' out' + (s.cacheReadTokens ? ' (' + s.cacheReadTokens + ' cached)' : '') + '</span>' +
        '<span class="chip">time: ' + esc(dur) + '</span>' +
      '</div>' +
      replyHtml;

    const rawEvents = state.events.get(id) || [];
    const blocks = [];
    let curStepGroup = null;
    const flushSteps = () => {
      if (curStepGroup && curStepGroup.steps.length > 0) blocks.push(curStepGroup);
      curStepGroup = null;
    };

    for (const ev of rawEvents) {
      if (ev.kind === "turn_end") continue;
      if (ev.kind === "atomic_step") {
        const d = ev.data || {};
        if (d.chat || (Array.isArray(d.chatLines) && d.chatLines.length > 0)) {
          flushSteps();
          blocks.push({ kind: "speech", ev });
          if (!d.chat && d.tool !== "say") {
            curStepGroup = { kind: "atomic_group", key: "grp_" + ev.id, ts: ev.ts, steps: [ev] };
          }
          continue;
        }
        if (!curStepGroup) {
          curStepGroup = { kind: "atomic_group", key: "grp_" + ev.id, ts: ev.ts, steps: [] };
        }
        curStepGroup.steps.push(ev);
      } else {
        flushSteps();
        blocks.push({ kind: ev.kind, ev });
      }
    }
    flushSteps();

    const htmlParts = [];
    for (const blk of blocks) {
      if (blk.kind === "turn_start") {
        const d = blk.ev.data || {};
        if (!d.observation) continue;
        if (!matchesFilter("turn_start", false) || !matchesSearch(d.observation)) continue;
        const dKey = "obs_init_" + id;
        htmlParts.push(
          '<div class="card digest">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><span>🌍 Initial Observation</span><span class="chip">budget ' + esc(d.budget) + '</span></div>' +
              '<span class="card-time">' + fmtTime(blk.ev.ts) + '</span>' +
            '</div>' +
            '<div class="card-body">' +
              '<details data-key="' + esc(dKey) + '"' + (isDetailsOpen(dKey, false) ? ' open' : '') + '>' +
                '<summary style="font-size:12px;color:var(--muted)">Show initial surroundings map</summary>' +
                '<pre class="pre-map" style="margin-top:8px">' + esc(d.observation) + '</pre>' +
              '</details>' +
            '</div>' +
          '</div>'
        );
      } else if (blk.kind === "llm_round") {
        const d = blk.ev.data || {};
        const calls = Array.isArray(d.toolCalls) ? d.toolCalls : [];
        const searchBlob = (d.thinking || "") + " " + (d.text || "") + " " + JSON.stringify(calls);
        if (!matchesFilter("llm_round", false) || !matchesSearch(searchBlob)) continue;
        const u = d.usage || {};
        const delegatedBadge = d.depth > 0 ? '<span class="delegated-tag">DELEGATED · ' + esc(d.robotName || d.robotId) + '</span>' : '';
        const thinkHtml = d.thinking
          ? '<div class="thought-label">Reasoning / Thinking</div><div class="thought-box">' + esc(d.thinking) + '</div>'
          : '<div style="color:var(--dim);font-size:12px;margin-bottom:6px">No explicit thinking text emitted this round.</div>';
        const textHtml = d.text
          ? '<div class="speech-bubble" style="margin-bottom:8px"><strong>Reply:</strong> ' + esc(d.text) + '</div>'
          : "";
        const callsHtml = calls.length > 0
          ? '<div class="tool-call-list">' + calls.map((tc) =>
              '<div class="tool-call-item"><span class="tool-name">' + esc(tc.name) + '</span>(<span class="tool-args">' + esc(JSON.stringify(tc.args || {})) + '</span>)</div>'
            ).join("") + '</div>'
          : "";
        htmlParts.push(
          '<div class="card think">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><span>🧠 LLM Round #' + esc(d.round) + (d.forcedSummary ? ' (Summary)' : '') + '</span>' + delegatedBadge + '<span class="chip">' + fmtMs(d.durationMs) + '</span><span class="chip">' + (u.inputTokens || 0) + '→' + (u.outputTokens || 0) + ' tok</span><span class="chip">' + esc(d.stopReason || "") + '</span></div>' +
              '<span class="card-time">' + fmtTime(blk.ev.ts) + '</span>' +
            '</div>' +
            '<div class="card-body">' + thinkHtml + textHtml + callsHtml + '</div>' +
          '</div>'
        );
      } else if (blk.kind === "observation") {
        const d = blk.ev.data || {};
        const searchBlob = (d.robotName || "") + " observe " + (d.output || "");
        if (!matchesFilter("observation", false) || !matchesSearch(searchBlob)) continue;
        htmlParts.push(
          '<div class="card view">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><span>🗺️ Observation · <span style="color:var(--view)">' + esc(d.robotName || d.robotId) + '</span></span><span class="chip">radius ' + esc(d.radius) + '</span></div>' +
              '<span class="card-time">' + fmtTime(blk.ev.ts) + '</span>' +
            '</div>' +
            '<div class="card-body"><pre class="pre-map">' + esc(d.output || "") + '</pre></div>' +
          '</div>'
        );
      } else if (blk.kind === "speech") {
        const d = blk.ev.data || {};
        const lines = Array.isArray(d.chatLines) && d.chatLines.length > 0
          ? d.chatLines
          : [{ robotName: d.robotName, robotColor: d.robotColor, to: d.chatTo, text: d.chat }];
        const searchBlob = lines.map((l) => (l.robotName || "") + " " + (l.text || "")).join(" ");
        if (!matchesFilter("speech", false) || !matchesSearch(searchBlob)) continue;
        const inner = lines.map((l) =>
          '<div class="speech-bubble" style="margin-bottom:4px">' +
            '<span class="robot-dot" style="background:' + safeColor(l.robotColor, "#4ade80") + '"></span>' +
            '<strong>' + esc(l.robotName || "Robot") + (l.to ? ' → ' + esc(l.to) : '') + ':</strong>' +
            '<span>“' + esc(l.text) + '”</span>' +
            '<span class="card-time" style="margin-left:auto">' + fmtTime(blk.ev.ts) + '</span>' +
          '</div>'
        ).join("");
        htmlParts.push('<div class="card chat"><div class="card-body">' + inner + '</div></div>');
      } else if (blk.kind === "atomic_group") {
        const steps = blk.steps;
        const hasErr = steps.some((st) => st.data && !st.data.ok);
        const searchBlob = steps.map((st) => (st.data?.robotName || "") + " " + (st.data?.tool || "") + " " + (st.data?.summary || "")).join(" ");
        if (!matchesFilter("atomic_group", hasErr) || !matchesSearch(searchBlob)) continue;
        const countsByBot = {};
        for (const st of steps) {
          const n = st.data?.robotName || st.data?.robotId || "Robot";
          countsByBot[n] = (countsByBot[n] || 0) + 1;
        }
        const botSummary = Object.entries(countsByBot).map(([k, v]) => k + " ×" + v).join(", ");
        const linesHtml = steps.map((st) => {
          const d = st.data || {};
          return (
            '<div class="step-line' + (d.ok ? '' : ' fail') + '">' +
              '<span class="' + (d.ok ? 'step-ok' : 'step-fail') + '">' + (d.ok ? '✓' : '✗') + '</span>' +
              '<span style="color:' + safeColor(d.robotColor, "#94a3b8") + ';min-width:46px">' + esc(d.robotName) + '</span>' +
              '<span style="color:#93c5fd;min-width:68px">' + esc(d.tool) + '</span>' +
              '<span>' + esc(d.summary) + '</span>' +
            '</div>'
          );
        }).join("");
        const dKey = blk.key;
        const openAttr = isDetailsOpen(dKey, hasErr || state.filter === "steps" || steps.length <= 4) ? " open" : "";
        htmlParts.push(
          '<div class="card steps">' +
            '<div class="card-body">' +
              '<details data-key="' + esc(dKey) + '"' + openAttr + '>' +
                '<summary style="font-size:12px"><span>⚙️ <strong>' + steps.length + '</strong> world action' + (steps.length === 1 ? '' : 's') + ' <span style="color:var(--muted)">(' + esc(botSummary) + ')</span></span><span class="card-time">' + fmtTime(blk.ts) + '</span></summary>' +
                '<div class="step-table">' + linesHtml + '</div>' +
              '</details>' +
            '</div>' +
          '</div>'
        );
      }
    }

    els.timeline.innerHTML = htmlParts.length > 0
      ? htmlParts.join("")
      : '<div class="empty"><p>No events match the current filter.</p></div>';
    els.timeline.scrollTop = prevScroll;
  }

  async function selectTurn(turnId) {
    state.selectedTurnId = turnId;
    renderSidebar();
    if (!state.fetchedTurns.has(turnId)) {
      try {
        const res = await fetch("/api/traces/" + encodeURIComponent(turnId));
        if (res.ok) {
          const json = await res.json();
          state.fetchedTurns.add(turnId);
          if (json.summary) upsertSummary(json.summary);
          if (Array.isArray(json.events)) mergeEvents(turnId, json.events);
        }
      } catch (e) {
        console.error("Failed to fetch turn trace:", e);
      }
    }
    if (state.selectedTurnId === turnId) {
      renderSidebar();
      renderDetail();
    }
  }

  async function loadInitial() {
    try {
      const res = await fetch("/api/traces");
      if (!res.ok) return;
      const json = await res.json();
      if (json.brain && (json.brain.model || json.brain.brain)) {
        els.modelBadge.style.display = "inline-flex";
        els.modelBadge.textContent = json.brain.brain + " · " + (json.brain.model || "");
      }
      const turns = Array.isArray(json.turns) ? json.turns : [];
      for (const s of turns.slice().reverse()) upsertSummary(s);
      renderSidebar();
      if (state.turnOrder.length > 0 && !state.selectedTurnId) {
        await selectTurn(state.turnOrder[0]);
      } else {
        renderDetail();
      }
    } catch (e) {
      console.error("Failed to load initial traces:", e);
    }
  }

  function connectStream() {
    const es = new EventSource("/api/traces/stream");
    es.onopen = () => {
      els.connBadge.className = "badge live";
      els.connBadge.innerHTML = '<span class="dot pulse"></span>Live';
    };
    es.onerror = () => {
      els.connBadge.className = "badge offline";
      els.connBadge.innerHTML = '<span class="dot"></span>Reconnecting…';
    };
    es.onmessage = (msg) => {
      try {
        const payload = JSON.parse(msg.data);
        if (payload.type === "cleared") {
          state.turns.clear();
          state.turnOrder = [];
          state.events.clear();
          state.fetchedTurns.clear();
          state.openDetails.clear();
          state.selectedTurnId = null;
          renderSidebar();
          renderDetail();
          return;
        }
        if (payload.type === "event" && payload.event && payload.summary) {
          const ev = payload.event;
          const isNew = !state.turns.has(ev.turnId);
          upsertSummary(payload.summary);
          mergeEvents(ev.turnId, [ev]);
          if (state.autoFollow && (isNew || !state.selectedTurnId)) {
            state.selectedTurnId = ev.turnId;
          }
          renderSidebar();
          if (state.selectedTurnId === ev.turnId) {
            const nearBottom = els.timeline.scrollHeight - els.timeline.scrollTop - els.timeline.clientHeight < 120;
            renderDetail();
            if (state.autoFollow && nearBottom) {
              els.timeline.scrollTop = els.timeline.scrollHeight;
            }
          }
        }
      } catch (e) {
        console.error("Bad SSE payload:", e);
      }
    };
  }

  // Persist open/closed <details> panels across live SSE re-renders
  els.timeline.addEventListener("toggle", (e) => {
    const target = e.target;
    if (target && target.tagName === "DETAILS") {
      const key = target.getAttribute("data-key");
      if (key) {
        if (target.open) state.openDetails.add(key);
        else state.openDetails.delete(key);
      }
    }
  }, true);

  els.turnList.addEventListener("click", (e) => {
    const item = e.target.closest(".turn-item");
    if (!item) return;
    const tid = item.getAttribute("data-turn");
    if (tid) {
      state.autoFollow = false;
      els.followBtn.classList.remove("active");
      selectTurn(tid);
    }
  });

  els.filterBar.addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-pill");
    if (!btn) return;
    state.filter = btn.getAttribute("data-filter") || "all";
    for (const el of els.filterBar.querySelectorAll(".filter-pill")) {
      el.classList.toggle("active", el === btn);
    }
    renderDetail();
  });

  els.searchInput.addEventListener("input", () => {
    state.search = els.searchInput.value;
    renderDetail();
  });

  els.followBtn.addEventListener("click", () => {
    state.autoFollow = !state.autoFollow;
    els.followBtn.classList.toggle("active", state.autoFollow);
    if (state.autoFollow && state.turnOrder.length > 0) {
      selectTurn(state.turnOrder[0]);
    }
  });

  els.clearBtn.addEventListener("click", async () => {
    await fetch("/api/traces/clear", { method: "POST" });
  });

  loadInitial();
  connectStream();
})();
</script>
</body>
</html>`;
}
