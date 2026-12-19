# RobotCraft

A 3D Minecraft-style browser game where you play a character on a voxel island **building and mining alongside robots powered by local open-weight models via Ollama (or any OpenAI-compatible local runtime), acting through MCP tools**. You talk to robots in plain language; they walk, mine, craft and build in turns — one MCP tool call is one action, and each prompt gives a robot a bounded budget of actions.

Design document: [`../docs/robotcraft-design.md`](../docs/robotcraft-design.md) · Local models & RAM selection guide: [`../docs/local-models.md`](../docs/local-models.md) · Cathedral map & blueprint design note: [`../docs/cathedral-map.md`](../docs/cathedral-map.md).

> **Cathedral map:** the save in `server/data/robotcraft.db` is currently a real-scale Gothic cathedral map (128 × 128 × 160, 1 block = 1 m, twin 78 m spires, crossing flèche, rose windows, walkable interior) built from a blueprint generator. `npm run dev` spawns you on the parvis facing the west front. Rebuild/reset it any time with `npm run map:cathedral` (backs up the previous save to `robotcraft.db.bak`); delete `server/data/robotcraft.db*` for a fresh default 128 × 48 × 128 world. `?hud=0&cam=x,y,z,yawDeg,pitchDeg` pins a spectator camera for screenshots and fly-throughs. See [`../docs/cathedral-map.md`](../docs/cathedral-map.md).

## Quick start

Requirements: **Node 24+** (uses built-in `node:sqlite`).

```bash
cd robotcraft
npm install
npm run dev
```

Open **http://localhost:5173**. The server listens on `ws://localhost:8787`.

### Robots: local open-weight models (`BRAIN=local-models`) vs. scripted demo brain

- **Local models brain (default, `BRAIN=local-models`).** Works with **any open-source model retrievable through Ollama** (or any OpenAI-compatible local server: vLLM, `llama-server`, LM Studio). See [`../docs/local-models.md`](../docs/local-models.md) for RAM-based model recommendations (8 GB to 96 GB+).
  - Supports native OpenAI `tool_calls`, `<tool_call>` XML, Tekken `name[ARGS]{...}`, `[TOOL_CALLS]`, and an **automatic prompt-mode fallback** when a model does not support Ollama's native `tools` API (e.g., `gemma2`, `llama3`, `deepseek-r1`).
  - Uses a compact, structured skillset and tactical context (`server/src/agent/skillset.ts`) to keep local models fast and accurate.
  - **Live model switching & pulling in the HUD:** Click the `🧠` model chip in the top-right corner of the game to switch between installed models or pull any new Ollama model without restarting the server.
- **Scripted demo brain (`BRAIN=fake`).** Deterministic offline brain driving the same in-process MCP tools through a fixed plan. Run anytime with `npm run dev:fake`.
- **Optional Claude brain (`BRAIN=claude`).** Still supported if you set `BRAIN=claude` with `ANTHROPIC_API_KEY`.

```bash
# Default: local models via Ollama (http://localhost:11434/v1; auto-selects installed model or gemma4:26b)
npm run dev

# Pick any Ollama model on startup
LOCAL_MODELS_MODEL=gemma4:26b npm run dev
LOCAL_MODELS_MODEL=qwen3:30b npm run dev
LOCAL_MODELS_MODEL=gemma2:latest npm run dev

# Point at vLLM or llama-server
LOCAL_MODELS_BASE_URL=http://localhost:8000/v1 LOCAL_MODELS_MODEL=<model-id> npm run dev

# Scripted demo brain (no LLM server needed)
npm run dev:fake

# Optional Claude API brain
ANTHROPIC_API_KEY=sk-ant-... npm run dev:claude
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
    agent/         local-models client (Ollama / OpenAI-compatible), compact skillset/context, Claude runner, prompt builder, tool conversion
    fake/          scripted demo brain (drives the real MCP tools)
    game/          turn scheduler (FIFO + budget + persistence) and WebSocket gateway
    db/            SQLite schema + store
  client/src/
    game/          Three.js engine: GameView, chunk mesher, world renderer, textures,
                   player controller, builder, robot views, avatar, effects
    state/         zustand store + WebSocket client
    ui/            React HUD components
  scripts/smoke-ws.mjs       end-to-end WS smoke test against a running server
  scripts/build-cathedral.ts builds the cathedral map save (npm run map:cathedral)
  server/src/world/cathedral.ts  the cathedral blueprint generator
```

## Configuration (env vars)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | WebSocket server port |
| `BRAIN` | `local-models` | `local-models` (any local Ollama / OpenAI-compatible model, default; aliases `local`/`ollama`), `fake`, or `claude` |
| `LOCAL_MODELS_BASE_URL` | `http://localhost:11434/v1` | Local Ollama or OpenAI-compatible server URL (also checks `OLLAMA_BASE_URL`, `OLLAMA_HOST`) |
| `LOCAL_MODELS_MODEL` | `gemma4:26b` | Any local model tag/ID (also checks `OLLAMA_MODEL`, `ROBOT_MODEL`; auto-picks an installed model if unset) |
| `LOCAL_MODELS_API_KEY` | *(empty)* | Optional bearer token if the OpenAI-compatible endpoint requires auth (also checks `OLLAMA_API_KEY`) |
| `LOCAL_MODELS_TEMPERATURE` | `0.2` | Sampling temperature for local calls (`0`–`2`; also checks `OLLAMA_TEMPERATURE`) |
| `LOCAL_MODELS_MAX_TOKENS` | `8192` | Max output tokens per local completion call (also checks `OLLAMA_MAX_TOKENS`) |
| `LOCAL_MODELS_TIMEOUT_MS` | `180000` | Per-request timeout (ms) for local LLM calls (also checks `OLLAMA_TIMEOUT_MS`) |
| `LOCAL_MODELS_NUM_CTX` | *(server default)* | Optional Ollama context window override (`options.num_ctx`; also checks `OLLAMA_NUM_CTX`) |
| `LOCAL_MODELS_REASONING_EFFORT` | *(unset)* | Optional `low` / `medium` / `high` / `max` passed as `reasoning_effort` (also checks `OLLAMA_REASONING_EFFORT`) |
| `ROBOT_MODEL` | `claude-opus-5-5` | Anthropic model (when `BRAIN=claude`) or fallback model name |
| `ROBOT_EFFORT` | `medium` | `low` / `medium` / `high` / `xhigh` / `max` (when `BRAIN=claude`) |
| `ACTIONS_PER_TURN` | `100` | Action budget per prompt (set lower to cap turn length/cost) |
| `MOVE_MAX_STEPS` | `8` | Max steps per `move_to` call |
| `MAX_ROBOTS` | `3` | Robots spawned next to the player (max 3) |
| `DAILY_TURN_CAP` | `200` | Max robot turns per day (cost guard) |
| `DB_PATH` | `./data/robotcraft.db` (relative to `server/`) | SQLite file |
| `WORLD_SEED` | `1337` | Seed for a fresh world |

## Tests & verification

```bash
npm test                     # 165 vitest tests: sim rules, pathfinding, observation,
                             # player build validation, fake brain via MCP, Claude runner loop,
                             # cathedral blueprint (architecture, walkability, roof coverage)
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
