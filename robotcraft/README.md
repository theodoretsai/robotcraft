# RobotCraft

A 3D Minecraft-style browser game where you play a character on a voxel island **building and mining alongside robots whose brains are Claude, acting through MCP tools**. You talk to robots in plain language; they walk, mine, craft and build in turns — one MCP tool call is one action, and each prompt gives a robot a bounded budget of actions.

Design document: [`../docs/robotcraft-design.md`](../docs/robotcraft-design.md) · Cathedral map & blueprint design note: [`../docs/cathedral-map.md`](../docs/cathedral-map.md) · Agent logger & CLI monitor: [`../docs/agent-logger.md`](../docs/agent-logger.md).

> **Cathedral map:** the save in `server/data/robotcraft.db` is currently a real-scale Gothic cathedral map (128 × 128 × 160, 1 block = 1 m, twin 78 m spires, crossing flèche, rose windows, walkable interior) built from a blueprint generator. `npm run dev` spawns you on the parvis facing the west front. Rebuild/reset it any time with `npm run map:cathedral` (backs up the previous save to `robotcraft.db.bak`); delete `server/data/robotcraft.db*` for a fresh default 128 × 48 × 128 world. `?hud=0&cam=x,y,z,yawDeg,pitchDeg` pins a spectator camera for screenshots and fly-throughs. See [`../docs/cathedral-map.md`](../docs/cathedral-map.md).

## Quick start

Requirements: **Node 24+** (uses built-in `node:sqlite`).

```bash
cd robotcraft
npm install
npm run dev
```

Open **http://localhost:5173**. The server listens on `ws://localhost:8787` and serves the live Agent Logger dashboard at **http://localhost:8787/dashboard** (see [`../docs/agent-logger.md`](../docs/agent-logger.md) for Chrome UI, JSONL file, HTTP/SSE, and `npm run logs` CLI monitoring).

### Robots: real Claude vs. scripted demo brain

- **Claude brain (default when credentials exist).** The robot runner calls the Claude API (`claude-opus-5-5` by default) with streaming, adaptive thinking, strict tool definitions, prompt caching over the static system prompt + tools, and server-side refusal fallbacks. Credentials come from `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) or a profile created with `ant auth login`. If you have credentials and type a prompt, the robot thinks with Claude.
- **Scripted demo brain (automatic fallback).** If no credentials are found, the server logs a notice and uses a deterministic scripted brain instead (`BRAIN=fake`): it drives the same in-process MCP tools through a fixed plan (observe → walk to the nearest tree → mine 3 logs → craft planks → place 2 planks). Force it anytime with `npm run dev:fake`. No API cost, no network.

```bash
ANTHROPIC_API_KEY=sk-ant-... npm run dev     # real Claude brain
npm run dev:fake                             # scripted demo brain
```

## Controls

| Input | Action |
|---|---|
| Click canvas | Capture mouse (pointer lock) |
| `W A S D` / mouse | Move / look |
| `Space` / `Shift` | Jump / sprint |
| Left mouse (hold) | Break the targeted block (crack overlay; tool tier rules apply) |
| Right mouse | Place the hotbar block on the highlighted face (ghost preview: green = legal, red = not) |
| `1`–`9`, mouse wheel | Select hotbar slot |
| `V` | Toggle first / third person |
| `E` (or `Enter`) | Talk to the robot in front of you: face a robot within reach and press E → prompt bar opens addressed to it; type a request, Enter to send |
| Click a robot | Select & inspect it (or pick in the prompt bar) |

Starting kit (default world): wood pickaxe, 32 planks, 32 cobblestone, 16 dirt. Stone & coal need a pickaxe (tier 1), iron ore needs a stone pickaxe (tier 2, robots can craft one). Bedrock is unbreakable. Drops go straight to your inventory. On the cathedral map the kit also carries the architectural blocks (stone_brick, limestone, slate, stained glass, gold) so you can keep building on the cathedral.

You can keep playing while a robot is working: the world is shared and edits apply immediately. Prompts are queued FIFO; one robot turn runs at a time.

## What's in the MVP

- **3D voxel world** — 128 × 48 × 128 island generated from a seed (hills, sand ring, stone, ~40 trees, coal & iron veins), rendered with chunked face-culled meshes (16³ chunks, texture atlas from procedural pixel art), sun + shadows, sky and fog. Worlds can be any size: the cathedral map is 128 × 128 × 160 with 10 extra decorative blocks (stone_brick, limestone, slate, gold, 6 stained-glass colours), each with a procedural texture.
- **Player character** — continuous AABB physics (walk, sprint, jump, gravity, collision), first-person camera with pointer lock, third-person toggle with a visible avatar, void respawn. Robots spawn next to you and face you.
- **Minecraft-style building** — crosshair DDA raycast (reach 5), block outline, ghost preview, hold-to-break with per-block times, tool tiers and crack overlay, particles, 9-slot hotbar with counts and icons. All player edits are validated server-side through the same rules the robots obey.
- **Robots (3 by default: Rusty, Bolt, Pip)** — turn-based LLM agents. Each turn: in-process MCP server (8 tools: `observe`, `inventory`, `move_to`, `mine`, `place`, `craft`, `say`, `ask_robot` — robots can ask teammate robots for help, which runs a short nested turn for the teammate and shows as robot-to-robot chat) → Claude tool-use loop → validated atomic actions → live deltas to the browser. Action budget 100/turn (practically non-binding), teammates asked via `ask_robot` get their own 30-action turn, failed calls cost 0, forced summary at budget end, parallel tool calls executed sequentially, 4.5-block reach, A* pathfinding (≤ 8 steps per `move_to`).
- **HUD** — prompt bar with robot selector, chat log (prompts, robot `say`, replies), robot inspector with live step feed and inventory, queue bar with active turn progress, hotbar, crosshair, contextual hints/toasts.
- **Persistence** — SQLite (`node:sqlite`): world snapshot (blocks + player + robots), turn rows with token usage & cache reads, append-only event log (robot actions and player edits). Autosave every 5s and after every turn; restart resumes exactly where you left off.

## Repo layout

```
robotcraft/
  shared/src/      blocks, recipes, constants, strict tool schemas (zod), WS protocol types
  server/src/
    world/         WorldSim (all rules), terrain gen, A* pathfinding, observation formatter
    mcp/           MCP server exposing the 7 tools (low-level SDK Server) + in-process transport
    agent/         Claude runner loop, prompt builder, tool conversion, Claude client wrapper, TraceBus logger
    dashboard/     Zero-dependency Chrome Agent Logger dashboard HTML/CSS/JS
    fake/          scripted demo brain (drives the real MCP tools)
    game/          turn scheduler (FIFO + budget + persistence) and HTTP/WebSocket gateway
    db/            SQLite schema + store (world saves, turns, events, agent_traces)
  client/src/
    game/          Three.js engine: GameView, chunk mesher, world renderer, textures,
                   player controller, builder, robot views, avatar, effects
    state/         zustand store + WebSocket client
    ui/            React HUD components
  scripts/smoke-ws.mjs       end-to-end WS smoke test against a running server
  scripts/agent-logs.ts      CLI & coding-agent log monitor (npm run logs)
  scripts/build-cathedral.ts builds the cathedral map save (npm run map:cathedral)
  server/src/world/cathedral.ts  the cathedral blueprint generator
```

## Configuration (env vars)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | WebSocket server port |
| `BRAIN` | `claude` | `claude` or `fake` (auto-falls back to `fake` without credentials) |
| `ROBOT_MODEL` | `claude-opus-5-5` | Anthropic model for robot turns |
| `ROBOT_EFFORT` | `medium` | `low` / `medium` / `high` / `xhigh` / `max` |
| `ACTIONS_PER_TURN` | `100` | Action budget per prompt (set lower to cap turn length/cost) |
| `MOVE_MAX_STEPS` | `8` | Max steps per `move_to` call |
| `MAX_ROBOTS` | `3` | Robots spawned next to the player (max 3) |
| `DAILY_TURN_CAP` | `200` | Max robot turns per day (cost guard) |
| `DB_PATH` | `./data/robotcraft.db` (relative to `server/`) | SQLite file |
| `TRACE_LOG_PATH` | `./data/agent-traces.jsonl` (relative to `server/`) | Append-only NDJSON trace log (`off` to disable) |
| `WORLD_SEED` | `1337` | Seed for a fresh world |

## Tests & verification

```bash
npm test                     # 170 vitest tests: sim rules, pathfinding, observation,
                             # player build validation, fake brain via MCP, Claude runner loop,
                             # agent logger/dashboard/SSE/CLI, cathedral blueprint
npm run logs -- --last 5     # inspect recent agent turns from terminal / coding agents
npm run logs -- --tail       # live-stream agent thoughts, observations, and actions
npm run map:cathedral        # regenerate the cathedral map save (~30 ms)
npm run typecheck            # shared + server + client
npm run build                # production build of the client

# End-to-end smoke test against a running server (scripted brain):
#   terminal 1:  BRAIN=fake npm run dev:server
#   terminal 2:  node scripts/smoke-ws.mjs
```

The smoke test checks: snapshot + world size, spawn placement (player on grass, three robots adjacent), player place → block delta + inventory decrease, break → delta + inventory restore, rejection of a floating placement, a full robot turn (`observe`, `move_to`, `mine` ×3, `craft`, `place` ×2) with block/inventory deltas and a reply, and FIFO ordering of queued turns.

## Known limitations (MVP)

- The real Claude brain path is covered by unit tests with a mocked Anthropic client and was exercised against the live API for simple prompts; complex build prompts are still slow (a 3×3 hut took 81 actions / ~6 minutes and multi-robot delegation can run much longer) and API billing errors now pause robot turns with a clear system message.
- A misbehaving robot is not the only failure mode: robots still build poorly without a blueprint — see [`../docs/cathedral-map.md`](../docs/cathedral-map.md) for the analysis and the proposed blueprint/design tools.
- Single human player, no crafting UI for the player (robots craft), no smelting, day/night, water, mobs or combat. See design doc §12 for the full out-of-scope list.
