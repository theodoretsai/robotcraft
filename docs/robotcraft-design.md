# RobotCraft — Design Document

**Status:** draft v0.2 for review · **Scope:** greenfield, nothing built yet
**Changes in v0.2:** the player is a unit in the world (not a free camera) with a first-person view and a Minecraft-style building system; world enlarged to 128 × 48 × 128; robots spawn next to the player.

## Context

The goal is a 3D Minecraft-style game where the workers are robots controlled by an LLM through an API. Players give robots natural-language prompts, and the robots carry them out by calling MCP tools: moving through the world, mining, collecting, crafting, placing blocks, building. The game is turn-based: one MCP tool call is one unit of action, and a robot's turn is a short chain of such calls.

Players are **also characters in the world**: you walk around the island in first person (third-person toggle), break and place blocks with a hotbar just like Minecraft, and build alongside your robots. The world is a shared, fully editable voxel world — what you build, the robots see and use; what they mine and build, you see and can build on.

This document is the design to review before writing code. The client is a real 3D voxel world (Three.js), not a 2D approximation. Sections cover the world model, the turn engine, the building system, the exact MCP tool surface, the LLM agent loop, the server and client internals, the data model, milestones, and how each milestone is verified.

---

## 1. The game in one page

- You are a character on an island of blocks (**128 × 48 × 128**), generated from a seed: grass hills, sand beaches, stone, ~40 trees, coal and iron ore veins.
- You move with WASD + mouse (pointer lock), jump with Space, and have a visible 3D avatar. First-person by default; `V` toggles a third-person view of yourself.
- You **build like Minecraft**: aim at a block with the crosshair, hold left-click to break it (with break timing and a crack overlay), right-click to place the block selected in your 9-slot hotbar (with a translucent ghost preview), scroll or press 1–9 to change blocks. Drops from broken blocks go straight into your inventory.
- **Robots spawn right next to you.** Each robot has a position, facing, inventory, and a turn queue.
- Select a robot (click it or pick it in the UI), type a prompt: *"Chop the nearest tree, turn the logs into planks, and build a 3×3 wall next to me."* The prompt enters that robot's turn queue.
- The server runs the turn: the robot's brain calls Claude, Claude answers with MCP tool calls, and each call is validated, applied to the world atomically, and shown live in the 3D view (the robot walks, swings its arm, blocks break and appear).
- When the robot stops calling tools — or runs out of its action budget — its summary appears in the chat log. The robot stays where it ended up and keeps its inventory.
- You can keep moving and building the whole time, including while a robot turn is running. The world is shared; robots see your edits on their very next action.

### Design principles

1. **The world simulation is the only authority.** Robots can only *propose* actions via MCP tools; the player's client only *requests* break/place actions. Every action is validated and applied by `WorldSim`.
2. **One rule set, two kinds of actors.** Player building and robot tool calls go through the same validation (reach, adjacency, tool tier, inventory, occupancy). The player cannot do anything the rules forbid robots, and vice versa.
3. **One tool call = one atomic action**, costing one action point.
4. **Bounded turns.** Generous action budget per prompt (default 100 — practically non-binding) and a hard iteration cap; no runaway loops, predictable cost.
5. **Bounded context.** Observations are small and capped; each prompt starts a fresh LLM context.
6. **Real MCP.** The robot runner is a genuine MCP client; the game exposes a genuine MCP server. Today they talk in-process; later the same server can be exposed over HTTP so external agents can drive robots.

---

## 2. Architecture

```
 ┌──────────────────────────┐   WebSocket    ┌──────────────────────────────────────────────────────┐
 │  Browser                 │◀─snapshot─────▶│  Game Server (one Node process)                      │
 │  Three.js 3D             │◀─deltas───────▶│                                                      │
 │  ├ PlayerController      │──player_state─▶│  ┌──────────────┐   prompt   ┌───────────────────┐  │
 │  ├ Builder (break/place) │──build_*──────▶│  │ WS Gateway   │───────────▶│ Turn Scheduler    │  │
 │  └ React UI overlay      │──prompt───────▶│  │  + player    │            │ (FIFO, one robot  │  │
 └──────────────────────────┘                │  │  validation  │            │  turn at a time)  │  │
                                              │  └──────┬───────┘            └─────────┬─────────┘  │
                                              │         │  player actions              ▼            │
                                              │         │            ┌──────────────────────────┐  │
                                              │         │            │ Robot Runner (agent loop)│  │
                                              │         │            │  MCP Client ◀──JSON──┐   │  │
                                              │         │            └───────────┬──────────┘   │  │
                                              │         │                        │              │  │
                                              │         │            ┌───────────▼──────────┐   │  │
                                              │         │            │ Claude API           │   │  │
                                              │         │            └──────────────────────┘   │  │
                                              │         ▼            ┌──────────────────────────┐  │
                                              │  ┌─────────────────┐ │ MCP Server (7 tools)     │  │
                                              │  │ World Sim       │◀┤ bound to one robot       │  │
                                              │  │ voxels, player, │ └──────────────────────────┘  │
                                              │  │ robots, items   │                               │
                                              │  └────────┬────────┘                               │
                                              │  ┌────────▼────────┐                               │
                                              │  │ SQLite          │                               │
                                              │  │ saves + events  │                               │
                                              │  └─────────────────┘                               │
                                              └──────────────────────────────────────────────────────┘
```

Everything on the server side runs in **one Node process** for v1. The pieces are separate modules with clear interfaces so they can be split later if needed.

### Walkthrough: one robot prompt

1. Player types a prompt for `robot_1` in the prompt bar (Enter releases pointer lock and focuses the bar). Client sends `{type: "prompt", robotId, text}`.
2. Scheduler appends a `TurnRequest` to the FIFO queue and broadcasts the updated queue to all clients.
3. When the queue reaches it and no other robot turn is running, the scheduler starts the turn and invokes the Robot Runner.
4. Runner creates an in-process MCP client/server pair bound to `robot_1`, fetches `tools/list`, and converts the MCP tool schemas into Claude tool definitions.
5. Runner builds the first user message (robot identity, status, nearby surface map, the prompt) and calls the Claude API with streaming, the static system prompt, and the tools.
6. Claude responds with one or more `tool_use` blocks — e.g. `move_to(66, 61)`.
7. Runner executes each call through MCP. The MCP server handler calls `WorldSim`, which validates and applies the action, and returns a compact JSON result plus the world delta.
8. Runner appends all `tool_result` blocks to the history and calls Claude again. Meanwhile the delta and a `turn.step` event were broadcast; the browser animates the robot walking.
9. Steps 6–8 repeat until Claude answers without tool calls, or the action budget (10) is spent. On exhaustion, one final request with `tool_choice: "none"` asks Claude to summarize what it did.
10. Runner posts the final text as the robot's chat reply, records token usage, persists the world snapshot and event log to SQLite, releases the world lock, and the scheduler starts the next queued turn.

### Walkthrough: the player doing things (in parallel, any time)

- **Moving:** the client simulates the player locally (input → velocity → AABB collision → camera) and sends `player_state {x, y, z, yaw, pitch}` about 12 times a second. The server sanity-checks it (finite, in bounds, not inside a solid block, speed within limits), stores it, and uses it for robot observations.
- **Breaking / placing:** the client does the aiming and timing (raycast from the camera, hold-to-break progress, ghost preview) and then sends `build_break {x, y, z}` or `build_place {x, y, z, block}`. The server re-validates against the same rules robots obey, applies the change through `WorldSim`, adjusts the player's inventory, and broadcasts the delta to everyone.
- Player actions never wait for a robot turn and never block it. The server is single-threaded, so every incoming message (tool call or player action) is applied atomically, one after another; robots simply see the player's edits in their next `observe` or tool call.

---

## 3. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Language | TypeScript everywhere | Shared types for blocks, tools, protocol, and constants; one language for client, server, and tests. |
| Repo | npm workspaces | `shared/`, `server/`, `client/`. |
| 3D client | **Three.js** + Vite + React | Three.js owns the 3D scene imperatively (chunked voxel meshes, player controller, effects); React renders only the 2D UI overlay. |
| UI state | Zustand | Bridges WebSocket messages into React and into the Three.js view. |
| Server | Node 22+, `ws` | Single process, event-driven. Turn-based; no game loop/tick. |
| MCP | `@modelcontextprotocol/sdk` | Server + client, connected via `InMemoryTransport` (real JSON-RPC MCP, no network). HTTP transport is a later option. |
| LLM | `@anthropic-ai/sdk`, model `claude-opus-5-5` | Streaming, adaptive thinking, tool use, prompt caching. Details in §7. |
| Persistence | SQLite via `better-sqlite3` | World snapshot (incl. player state) + append-only event log + turn/token records. |
| Validation | Zod | Tool and protocol schemas in `shared/`; reused for MCP registration, strict Claude tool definitions, and runtime checks. |
| Snapshot packing | `fflate` | Deflate-compress the 786 KB block array before base64 for the initial snapshot. |
| Tests | Vitest | Sim actions, pathfinding, observation, build-rule validation, runner loop with a mocked Anthropic client. |

Deliberately **not** used: a physics engine (voxel AABB collision is ~100 lines), an ECS library (~10 entity types), a separate database server.

---

## 4. The 3D world model

### Coordinates and dimensions

- Right-handed, Y up (Three.js native). **+X = east, +Y = up, +Z = south.** Facing north = −Z.
- World size: **128 × 48 × 128** (`SX=128, SY=48, SZ=128`), 786,432 cells. Configurable in `shared/constants.ts`. Finite; the sea is bottomless — falling off the edge below y = 0 respawns the player at the spawn point, and robots are clamped to the lowest floor.
- A block at integer cell `(x, y, z)` is a cube covering `[x, x+1] × [y, y+1] × [z, z+1]`, centered at `(x + 0.5, y + 0.5, z + 0.5)`.
- Storage: `Uint8Array` of block ids, index `x + SX * (z + SZ * y)`. (786 KB — trivial in memory, one SQLite BLOB on disk.)

### Block registry (`shared/src/blocks.ts`)

Single source of truth, used by the sim, the observation formatter, the prompt reference, the player's build rules, and the client textures.

| id | Block | Letter | Solid | Min tool tier | Drops | Break time (s) | Notes |
|---|---|---|---|---|---|---|---|
| 0 | air | `.` | no | — | — | — | |
| 1 | bedrock | `B` | yes | ∞ (unbreakable) | — | — | floor at y = 0 |
| 2 | stone | `S` | yes | 1 | cobblestone ×1 | 3.0 | |
| 3 | dirt | `D` | yes | 0 | dirt ×1 | 0.75 | |
| 4 | grass | `G` | yes | 0 | dirt ×1 | 0.75 | surface block |
| 5 | sand | `N` | yes | 0 | sand ×1 | 0.75 | no gravity in v1 |
| 6 | log | `L` | yes | 0 | log ×1 | 1.5 | tree trunk |
| 7 | leaves | `V` | yes | 0 | — | 0.2 | breaks, no drop |
| 8 | planks | `P` | yes | 0 | planks ×1 | 1.5 | crafted |
| 9 | cobblestone | `C` | yes | 0 | cobblestone ×1 | 3.0 | mined from stone, placeable |
| 10 | coal_ore | `O` | yes | 1 | coal ×1 | 3.0 | coal is an item only |
| 11 | iron_ore | `I` | yes | 2 | iron_ore ×1 | 3.0 | placeable block item |

Non-block items: `stick`, `coal`, `wood_pickaxe` (tier 1), `stone_pickaxe` (tier 2). Every block is also an item with the same name; inventory is `Record<ItemName, number>`. An actor's **tool tier** = highest pickaxe tier in its inventory (0 = bare hands).

### Recipes (`shared/src/recipes.ts`) — used by robots' `craft` tool

| Recipe | Inputs | Output |
|---|---|---|
| `planks` | log ×1 | planks ×4 |
| `stick` | planks ×2 | stick ×4 |
| `wood_pickaxe` | planks ×3, stick ×2 | wood_pickaxe ×1 |
| `stone_pickaxe` | cobblestone ×3, stick ×2 | stone_pickaxe ×1 |

Tools don't wear out in v1. (The player has no crafting UI in v1 — see §12.)

### Terrain generation (`server/src/world/terrain.ts`)

Seeded and deterministic (tests get fixed worlds; saves store the full block array so generation changes never corrupt a save):

1. Seeded hash-based 3-octave value-noise fBm over the 128 × 128 grid → height map h ∈ [8, 22].
2. Fill each column: y = 0 bedrock; y = 1..h−3 stone; y = h−2..h−1 dirt; y = h grass, or sand where h ≤ 10 (beach ring around the island).
3. Ore veins: random-walk veins replacing stone — ~240 coal_ore cells with y ≤ 12, ~110 iron_ore cells with y ≤ 8.
4. Trees: ~40 trees on grass, ≥ 5 cells apart, outside the spawn clearing: trunk of 4–5 logs, leaf blob radius 2 around the top.
5. **Spawn selection:** scan outward from the world center (64, 64) for the nearest grass area that is flat (height spread ≤ 1 over a 7 × 7 footprint). Player spawns at the center of it. Clear any trees within 4 blocks.

### Spawns

- **Player:** stands on the surface at the spawn column: `pos = (64.5, h + 1, 64.5)` with grass below.
- **Robots:** all robots (2–3 in v1) spawn **next to the player**, on the nearest valid standing cells to the player's column (e.g. offsets (±2, 0) and (0, +2) in the player's row/column, same surface height). Trees/leaves in those cells are cleared during spawn selection. Nobody is placed inside a block or inside another actor.

### Actors in the world

| | Robot | Player |
|---|---|---|
| Position | Cell-based: feet cell `(x, y, z)` (ints), occupies that cell + the one above | Continuous: feet `(x, y, z)` (floats), AABB 0.6 × 1.8 × 0.6, eye at +1.62 |
| Movement | `move_to` via A* on standing cells (≤ 8 steps per call) | WASD + jump, client-simulated, reported via `player_state` |
| Editing | MCP tools `mine` / `place` | `build_break` / `build_place` messages |
| Reach | 4.5 blocks from chest | 5.0 blocks from eye |
| Inventory | Yes | Yes (hotbar shows it) |
| Controlled by | LLM (turn-based) | The person at the keyboard (real-time) |

- Robots treat the player's occupied column as blocked when pathfinding, just like other robots. The player does not collide with robots physically in v1 (you can walk through them; robots never stand where you are because placing/standing rules forbid it — and the player simply pushes past if a robot walks into them).
- Robots cannot touch the player's inventory or health; the player cannot issue tool calls. There is no combat in v1.

---

## 5. Turns, actions, and the rules of the world

### Robot turn lifecycle

```
TurnRequest { turnId, robotId, prompt, requestedBy }
```

- The scheduler runs **one robot turn at a time** (a world lock for robot turns). Prompts submitted while a turn runs are queued FIFO; the UI shows queue positions.
- A turn has an **action budget** (default `ACTIONS_PER_TURN = 100`, high enough that a robot is not cut off mid-task; lower it via env to cap cost).
- **Read-only tools are free** (`observe`, `inventory`). **Successful state-changing actions cost 1.** **Failed actions cost 0** (the robot learns the error and may retry; a strict iteration cap of `2 × budget + 4` LLM calls bounds pathological retry loops).
- Each action is applied atomically: validate → mutate → produce delta + event → return result. Nothing is partially applied.
- A turn ends when Claude returns a response with no tool calls (`end_turn`), the budget is spent (then one forced-summary request), or a refusal/API failure occurs.
- Prompts for a busy robot still queue ("after that, build a roof").

### Player actions are outside the turn lock

- The player acts continuously in real time. Each `player_state`, `build_break`, and `build_place` message is handled synchronously on receipt — it never waits for a robot turn and never blocks one.
- Because the server is single-threaded and every handler is synchronous, ordering between a robot tool call and a player edit is always well-defined: whoever's message is processed first wins, and the other sees the resulting state.
- If a robot was about to `place` where the player just placed, the robot gets a normal `TARGET_OCCUPIED`/expected error and adapts. If the player digs a hole under a robot, the robot falls on its next settle.

### Shared validation rules (one implementation in `WorldSim`)

| Rule | Value |
|---|---|
| Reach | Robot 4.5 from chest; player 5.0 from eye |
| `mine` / `break` | Target non-air; in reach; block's `min_tier` ≤ actor's tool tier; bedrock unbreakable |
| `place` | Target cell is air; in reach; face-adjacent to ≥ 1 non-air block; not inside any robot's two cells or intersecting the player's AABB; actor holds the block; consumes 1 |
| `craft` | Inputs available per recipe (robots only) |
| Settle | After any block removal, robot without support falls to its column top; player falls under client physics |
| Break drops | Added straight to the acting actor's inventory |

### Events and deltas

Every applied change (robot or player) emits:

- a **delta** for 3D clients (`block` change, `robot` move/facing, `inventory` change), and
- an **event** row in SQLite: `{turnId, seq, actor, kind, payload}` (`turnId` is null for player actions).

The event log is the replay/debug record and the source of the in-game action feed.

---

## 6. MCP tool surface

The MCP server is created per turn and bound to one robot (`robotId`), so handlers know who is acting without the LLM passing its own identity.

### Conventions

- Tool names are snake_case; arguments are strict Zod schemas (all fields required, no extra properties) so they double as Claude `strict: true` tool definitions.
- Results are **compact JSON text** containing everything the robot needs to decide its next step:

```jsonc
// success
{ "ok": true, "cost": 1, "data": { "moved_to": [66, 9, 61], "arrived": false, "steps_left": 3,
  "inventory_delta": { "log": 1 } } }
// failure — a normal, expected result the model should react to
{ "ok": false, "cost": 0, "error": { "code": "OUT_OF_REACH",
  "message": "Block (70,9,58) is 6.2 blocks away; reach is 4.5." } }
```

- Stable error codes: `OUT_OF_REACH`, `NOT_ADJACENT`, `BLOCKED`, `NO_ITEM`, `TOO_HARD`, `UNBREAKABLE`, `TARGET_OCCUPIED`, `UNREACHABLE`, `BAD_ARGUMENT`, `BUDGET_EXHAUSTED`.

### Tools

| Tool | Cost | Arguments | Rules | Result `data` |
|---|---|---|---|---|
| `observe` | 0 | `radius?: int` 1–4 (default 2) | Bounded snapshot around the robot (format below). | `self`, `surface` grid, `robots`, `players`, `legend` |
| `inventory` | 0 | — | Current inventory, tool tier, position, facing. | `items`, `tool_tier`, `pos`, `facing` |
| `move_to` | 1 | `x: int, z: int` | A* over standing cells; moves up to **8 steps** per call toward column `(x,z)`. Path avoids other robots and the player's column. If the path is longer than 8, takes the first 8 steps and reports `arrived:false, steps_left`. | `path`, `moved_to`, `arrived`, `steps_left` |
| `mine` | 1 | `x, y, z: int` | Target non-air, in reach, `min_tier` ≤ tool tier. Block becomes air; drops to inventory; robots standing on removed blocks fall. | `block`, `dropped`, `inventory_delta` |
| `place` | 1 | `x, y, z: int, block: string` | Target air, in reach, face-adjacent to a non-air block, not inside a robot or the player; actor holds `block`; consumes 1. | `placed`, `inventory_delta` |
| `craft` | 1 | `recipe: string, count?: int` 1–8 | Inputs available per recipe table; consumes inputs, adds outputs. | `recipe`, `count`, `inventory_delta` |
| `say` | 1 | `text: string` ≤ 200 chars | Broadcast to the chat log (player and other robots). | `sent: true` |
| `ask_robot` | 1 | `robot: string, message: string` ≤ 300 chars | Robot-to-robot: ask a teammate (by name or id) — the teammate runs a nested turn with its own budget (30 actions) in the same world and returns its reply; both sides of the exchange appear in chat. Depth-limited: a robot helping a teammate cannot ask others. | `robot`, `reply`, `actions_used_by_robot` |

*Deferred (not in v1): `drop` / `pickup` item handoff, blueprint `build` tools, player-issued tool calling.*

**Movement rules for `move_to`:** a column's standing cell is `y = top(x,z) + 1` where `top` is the highest solid block. A step to neighbor column `(x',z')` at standing height `y'` is allowed when `y' − y ≤ 1` (step up at most one block; any drop is allowed) and cells `(x', y', z')` and `(x', y'+1, z')` are air. A target column is invalid if occupied by another robot, contains the player, or has no solid block.

### `observe` format

Bounded (radius 4 → 9 × 9 = 81 cells ≈ a few hundred tokens), absolute coordinates, human-readable text so the model makes fewer arithmetic mistakes:

```
SELF robot_1 @ (66, 9, 61) facing west(-x) | tool_tier: 1 (wood_pickaxe)
INVENTORY: log x3, planks x4, stick x2, wood_pickaxe x1
SURFACE (topmost block per column, block@y), radius 2:
          x=64   x=65   x=66   x=67   x=68
  z=59     G@9    G@9    G@10   G@10   G@9
  z=60     G@9    D@8    G@9    V@12   G@9
  z=61     G@9    G@9    @9     G@9    G@9
  z=62     G@9    G@10   G@10   G@9    G@9
  z=63     N@8    N@8    G@9    G@9    G@9
LEGEND: G=grass D=dirt N=sand V=leaves ... (only letters present)
ROBOTS: robot_2 @ (68, 9, 60), idle
PLAYERS: Alex @ (64, 9, 60), 2 blocks away, looking at you
```

- `@` marks the observing robot's own column. The surface grid shows the topmost non-air block and its y, so hills, holes, tree canopies, the player's buildings, and exposed ore all appear correctly. Underground blocks show up once exposed as a column's top.
- `PLAYERS:` lists players within radius 6 (cell-rounded position, distance, and a short state note: idle / moving / breaking / placing), so robots know where you are and what you're doing. The player is never an obstacle to avoid; robots just shouldn't place blocks on them.

---

## 7. Robot brain — the Claude agent loop

### Model and request settings

- Model: **`claude-opus-5-5`** (configurable; `ROBOT_MODEL` env).
- `thinking: { type: "adaptive" }` and `output_config: { effort: "medium" }` by default; `"low"` suits simple fetch/mining turns, `"high"` suits multi-step building plans. Effort is a config knob to tune once real prompts are running.
- `max_tokens: 64000` per LLM step (streaming) — adaptive thinking counts toward it, so planning a large build is never truncated mid-thought; outputs are mostly tool calls plus a short summary.
- Streaming via `client.beta.messages.stream(...).finalMessage()`; stream events are forwarded to the UI (thinking indicator, live text).
- Beta header `server-side-fallback-2026-07-01` with `fallbacks: "default"`: if a safety classifier produces `stop_reason: "refusal"`, the request is retried on a fallback model instead of killing the turn. The runner still checks `stop_reason` first and, on a final refusal, ends the turn with "I couldn't do that."

### System prompt (static — built once at boot, shared by all robots and turns)

Generated from the block registry and recipe table so it can never drift from the sim:

1. What you are: a robot worker in a block world, acting only through tools.
2. World rules summary: blocks, tools/tiers, recipes, tool costs, action budget, reach, movement rules; a player character may be nearby and building in the same world.
3. Tool-use guidance: one call = one action; use `observe`/`inventory` freely when unsure; don't repeat a failed call unchanged; if a task is impossible, say so plainly.
4. Response style: brief; end a turn with a one-or-two-sentence summary of what was done or why not; use `say` for messages to the player/other robots.

Robot name/persona is **not** in the system prompt (keeps the prefix identical across robots for caching); it goes in the first user message.

### First user message (per turn)

```
You are robot_1 ("Rusty"), accent color orange.
TASK FROM PLAYER: "Chop the nearest tree and craft planks."

STATUS: pos (66,9,61), facing west, tool_tier 0 (bare hands)
INVENTORY: (empty)
ACTION BUDGET THIS TURN: 10
WORLD TIME: turn #4, recent events: player placed planks at (64,9,59) (just now)

SURROUNDINGS:
<the same text `observe(2)` would return>
```

### Tool definitions

Converted directly from MCP `tools/list` at the start of the turn: MCP `name`, `description`, `inputSchema` → Claude `{ name, description, input_schema, strict: true }`. Schemas are authored once in `shared/src/toolSchemas.ts` (Zod → JSON Schema with `additionalProperties: false`) and registered on the MCP server, so the LLM-facing schema and the enforced schema are the same object.

### Loop

```ts
async function runTurn(robot: Robot, prompt: string) {
  const mcp = await openInProcessMcp(robot.id);        // bound to this robot
  const tools = toAnthropicTools(await mcp.listTools()); // strict: true
  const messages = [{ role: "user", content: firstUserMessage(robot, prompt) }];
  let used = 0, llmCalls = 0;
  const budget = config.actionsPerTurn;
  const maxLlmCalls = 2 * budget + 4;

  while (true) {
    llmCalls++;
    const resp = await callClaude({ system: SYSTEM, tools, messages });
    if (resp.stop_reason === "refusal") return endTurn("I couldn't do that.");
    messages.push({ role: "assistant", content: resp.content });

    const calls = resp.content.filter(isToolUse);
    if (calls.length === 0 || resp.stop_reason !== "tool_use") {
      return endTurn(textOf(resp));                    // normal finish
    }

    const results = [];
    for (const call of calls) {                        // parallel calls: run in order
      if (used >= budget) {
        results.push(toolError(call.id, "BUDGET_EXHAUSTED"));
        continue;
      }
      const r = await mcp.callTool(call.name, call.arguments);
      if (r.cost > 0) used++;
      broadcastTurnStep(robot, call, r);
      results.push(toolResult(call.id, r));
    }
    messages.push({ role: "user", content: results });

    if (used >= budget || llmCalls >= maxLlmCalls) {
      // one forced-summary request: tool_choice "none", model must answer in text
      messages.push({ role: "user", content: "Action budget reached. Summarize what you accomplished and what remains." });
      const final = await callClaude({ system: SYSTEM, tools, messages, toolChoice: "none" });
      return endTurn(textOf(final));
    }
  }
}
```

Notes:

- **Parallel tool calls:** Claude may return several `tool_use` blocks in one message. They execute **sequentially in order** so each sees the state left by the previous one, and each counts against the budget. All `tool_result` blocks go back in a single user message.
- **Forced finish** uses `tool_choice: { type: "none" }` (supported on Opus 5.5; forced `any`/`tool` is not). If the model returns nothing, the runner synthesizes "Did N of M planned actions" from the event log.
- **Errors:** SDK typed errors handled most-specific-first (`RateLimitError` — SDK already retries; if exhausted, the turn ends with a "rate limited, try again" reply; connection errors likewise; anything else logged and surfaced as a failed turn). Applied actions are never rolled back on API failure.
- **Abort:** a cancel flag (checked between LLM calls) lets the scheduler stop a turn early (server shutdown); partial state stays applied.

### Prompt caching

- Request prefix order is `tools → system → messages`. Tool definitions and the system prompt are **byte-identical** across all robots and turns — they are the cached prefix.
- Set `cache_control: { type: "ephemeral" }` on the last tool definition and on the system block (or top-level auto-caching).
- Everything volatile — robot identity, prompt, status, observations, tool results — lives in `messages`, after the breakpoint, so it never invalidates the cache.
- Within a 10-step turn, calls 2..10 read the cached prefix; across turns the same prefix is reused.
- Verify in turn logs: `usage.cache_read_input_tokens > 0` after the first step. If it stays zero, something volatile leaked into the prefix.

### Context strategy

- **Fresh context per prompt.** Long-term persistence is the world + inventory, not chat history. The first user message carries a compact status and the last few events, so prompts stay small and the robot can't be confused by stale observations.
- Within a turn, history grows by one assistant message + one tool-result message per step, bounded by the action budget (≤ ~12 steps). No compaction or memory tool is needed at this scale.

### Cost accounting

Every turn row stores `input_tokens`, `output_tokens`, `cache_read_tokens`, `actions_used`. A `DAILY_TURN_CAP` env guards runaway spend. Cost is bounded structurally: ≤ 100 actions, ≤ 204 LLM calls, ≤ 64k output tokens each.

---

## 8. Server design

### Modules

```
server/src/
  index.ts               bootstrap: config, db, world, ws, scheduler
  config.ts              env + defaults
  world/
    world.ts             WorldSim: grid, actors, inventories, apply(action) → {result, delta, events}
    terrain.ts           seeded generation, spawn selection
    pathfind.ts          A* over standing cells
    player.ts            PlayerState, validatePlayerState(), reject/accept build requests
  mcp/
    server.ts            buildMcpServer(robotId, world): registers the 7 tools on McpServer
    transport.ts         InMemoryTransport pair per turn
  agent/
    runner.ts            the loop in §7
    prompt.ts            static system prompt (from registry), firstUserMessage()
    tools.ts             MCP tools/list → Anthropic tool defs; result text formatting
    claude.ts            thin wrapper: stream + finalMessage + usage extraction
  game/
    scheduler.ts         robot turn FIFO queue, world lock, broadcast hooks
    gateway.ts           ws server; snapshot on connect; handles prompt, player_state, build_*; broadcasts
  db/
    schema.ts  store.ts  save/load snapshot (incl. player), insert turn + events
  fake/
    scriptedBrain.ts     deterministic tool-call plan for tests/demo without LLM
```

`WorldSim.apply()` is a single switch over action types (`move_to`, `mine`, `place`, `craft`, `say`) with the acting `Actor` (a robot or the player) as a parameter; it returns a standardized `ActionResult`. MCP tool handlers and the gateway's `build_*` handlers are both thin wrappers around it — that is what keeps player and robot rules identical.

### WebSocket protocol (JSON)

Client → server:

| Message | Payload | Handled as |
|---|---|---|
| `prompt` | `{ robotId, text }` (text ≤ 500 chars) | enqueue a robot turn |
| `player_state` | `{ x, y, z, yaw, pitch }` (throttled ~12 Hz) | sanity-checked, stored, used for observations; rejected if not finite, out of bounds, inside a solid block, or moving faster than the speed limit allows since the last report (small slack for latency) |
| `build_place` | `{ x, y, z, block }` — the candidate air cell | validated + applied via `WorldSim` as the player |
| `build_break` | `{ x, y, z }` | validated + applied via `WorldSim` as the player |

Server → client:

| Message | Payload |
|---|---|
| `snapshot` | `{ rev, size, blocks (deflate + base64), player, robots[], queue[], turnCap }` — sent on connect |
| `delta` | `{ rev, changes: [ {kind:"block", x,y,z,id} \| {kind:"robot", id, x,y,z, facing} \| {kind:"inventory", actor, items} ] }` |
| `chat` | `{ from: {kind:"player"\|"robot", id, name}, text, turnId }` |
| `turn` | `{ turnId, robotId, phase: "queued"\|"started"\|"step"\|"ended", … }` — `step` carries `{ tool, args, ok, cost, summary }`; `ended` carries `{ reply, actionsUsed, usage }` |
| `queue` | `{ items: [{ turnId, robotId, prompt, by }] }` |

- The initial block array is 786 KB raw; deflated + base64 it's a fraction of that on the wire. Deltas then keep the client in sync block by block.
- The player's own `player_state` is not echoed back to the sender (it already predicts its movement). Rejected `build_*` requests get a `build_reject { reason }` to the sender (out-of-sync safety net; the client should already have prevented them).
- Robot deltas include the path taken so the client can animate the walk cell by cell.

### SQLite schema

```sql
CREATE TABLE saves (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seed INTEGER NOT NULL, sx INT NOT NULL, sy INT NOT NULL, sz INT NOT NULL,
  rev INTEGER NOT NULL, blocks BLOB NOT NULL, robots TEXT NOT NULL, player TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE turns (
  id TEXT PRIMARY KEY, robot_id TEXT NOT NULL, prompt TEXT NOT NULL, reply TEXT,
  actions_used INT DEFAULT 0, error TEXT,
  input_tokens INT DEFAULT 0, output_tokens INT DEFAULT 0, cache_read_tokens INT DEFAULT 0,
  started_at TEXT, ended_at TEXT
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT, seq INT, actor TEXT, kind TEXT, payload TEXT, created_at TEXT
);
```

- `blocks` is the 786 KB `Uint8Array`; `player` is JSON `{pos, yaw, pitch, inventory}`; `robots` is the robot array JSON.
- The snapshot is written at the end of every robot turn, and at most every ~5 s for player-only edits (player movement saves the position on that same cadence) in the same transaction as the events.
- On boot: load `saves` if present, otherwise generate from seed and write it.

### Config (env with defaults)

`PORT=8787`, `ROBOT_MODEL=claude-opus-5-5`, `ROBOT_EFFORT=medium`, `ACTIONS_PER_TURN=100`, `MOVE_MAX_STEPS=8`, `MAX_ROBOTS=3`, `PLAYER_REACH=5`, `DAILY_TURN_CAP=200`, `BRAIN=claude|fake`, `DB_PATH=./data/robotcraft.db`, `WORLD_SEED=1337`. Credentials come from `ant auth login` (SDK picks it up) or `ANTHROPIC_API_KEY`.

---

## 9. Client design (3D)

### Scene and rendering

- `WebGLRenderer` (antialias, `ACESFilmicToneMapping`, pixel ratio capped at 2), sky gradient + light fog, perspective camera (75° FOV).
- Lighting: directional sun (soft shadows) + hemisphere fill.
- **Chunked voxel renderer** (the world is now 786k cells — too big to draw every block as an instance):
  - World split into **16 × 16 × 16 chunks** → 8 × 8 × 3 = 192 chunks.
  - Each chunk builds one `BufferGeometry` containing **only visible faces** (a face is emitted only when the neighboring cell is air or out of bounds, sampled from the global block array across chunk borders). ~16k top faces + exposed cliff/building sides — a few hundred thousand triangles total instead of millions.
  - One `MeshLambertMaterial` with a texture atlas (the procedural 16 × 16 tiles packed into one canvas texture, `NearestFilter`, sRGB). Per-vertex ambient occlusion is optional polish.
  - On a block delta: mark the block's chunk dirty (plus the neighbor chunk if the block sits on a border); rebuild dirty meshes once per frame (coalesced). A rebuild takes ~1–3 ms for a surface chunk.
  - Drawing: 192 chunk meshes, one material → very low draw-call count; 60 fps on a laptop GPU.
- **Procedural block textures:** 16 × 16 pixel-art tiles drawn at boot on offscreen canvases (grass top / dirt-grass side / dirt, stone speckle, cobble pattern, log rings/side, planks lines, ore chunks, sand, leaves, bedrock). No art pipeline needed to start; PNGs can replace them later.

### Player controller (`PlayerController.ts`)

- **Input:** click canvas to capture the mouse (Pointer Lock); `Esc` releases it; `Enter` releases it and focuses the prompt bar. `WASD` move, `Space` jump, `Shift` sprint, `V` toggle first/third person, `1–9` / mouse wheel select hotbar slot, `LMB` break, `RMB` place.
- **Camera:** first-person at the player's eye (`pos.y + 1.62`); mouse deltas → yaw/pitch (pitch clamped ±89°). Third-person (`V`): camera orbits behind the avatar with the same yaw/pitch, pulled in by a raycast so walls don't block the view. Player avatar: a simple humanoid/robot-like figure (torso, head, two arms, two legs) in a fixed outfit color; in first person it's hidden from the own-camera but still exists as your world avatar.
- **Physics (client-side, fixed 60 Hz step):** gravity 28 blocks/s², walk 4.3 blocks/s (sprint 5.6), jump velocity 8.4 blocks/s (≈ 1.25-block hop: one-block ledges are jumped with Space, like Minecraft), terminal velocity capped.
- **Collision:** axis-separated swept AABB against the voxel grid (move X, resolve; move Z, resolve; move Y, resolve), 0.6 × 1.8 × 0.6. Ground check → can jump; jumping into a ceiling stops cleanly.
- **Void:** if you fall below y = 0, you respawn at the spawn point with your inventory intact.
- **Reporting:** every ~80 ms while moving/looking, client sends `player_state {x, y, z, yaw, pitch}`; the last sent position is what the server uses for reach checks on `build_*`.
- Clicking the canvas captures the mouse *and* selects: if the first raycast hits a robot, that robot becomes the selected robot (crosshair not needed for that — use a normal center-screen ray).

### Building system (`Builder.ts` + UI)

Minecraft-style, survival-flavored:

- **Crosshair** `+` at screen center.
- **Targeting:** a DDA voxel raycast (Amanatides–Woo) from the camera eye along the view direction, max distance **5.0** → hit cell + hit face normal. Works the same in first and third person (third person casts from the camera through the crosshair).
- **Block highlight:** the targeted block gets the classic thin black wireframe outline, updated every frame.
- **Hotbar:** 9 slots at the bottom center. Each slot shows a block icon (drawn from the same procedural tile) and the stack count; slots are filled automatically from placeable blocks in the player's inventory in a fixed order (planks, cobblestone, dirt, stone, log, sand, …). Selected slot is highlighted, with the block's name shown briefly above the bar. Empty slots are blank. Mouse wheel / `1–9` change the selection.
- **Starting kit:** `wood_pickaxe ×1`, `planks ×32`, `cobblestone ×32`, `dirt ×16` — you can build immediately, and you can mine stone and coal (tier 1). Iron needs a stone pickaxe, which only robots can craft in v1 (ask a robot!).
- **Placing (RMB):** candidate cell = hit cell + face normal. While aiming, a translucent **ghost preview** of the selected block is drawn there — tinted green if the placement is currently legal, red if not (floating, out of reach, inside yourself/a robot, no stock). Clicking sends `build_place {x, y, z, block}`. The server applies it, broadcasts the block delta + your new inventory; the client plays a place puff and updates the hotbar count.
- **Breaking (hold LMB):** progress accumulates while the same block stays targeted. Required time = the block's `break time` from the registry, divided by the tool-speed multiplier (wood pickaxe ×2 on stone/cobble/ore, stone pickaxe ×4). If the block's `min_tier` exceeds your tool tier, mining gives no progress and a hint line says what tool is needed ("needs a pickaxe"). **Crack overlay:** the block darkens in 10 stages as progress builds; releasing the button or aiming elsewhere resets it. On completion the client sends `build_break {x, y, z}`; the server re-validates and applies it, drops go straight into your inventory, and a particle burst plays in the block's colors.
- **Client/server agreement:** the client only *predicts and animates*; every mutation is validated and applied by the server through the same `WorldSim` rules as the robots. If the server rejects (e.g. the block changed a moment ago), the client shows a brief "blocked" flash and does nothing.

### Robot rendering and animation

- Each robot is a `THREE.Group` of primitives: box chassis, box head with two emissive eye cubes, antenna, a pivoting arm block; tinted with the robot's accent color; a pulsing ground ring when selected; a floating name label (canvas-texture sprite).
- **Movement:** on a robot delta, tween the group along the reported path at ~6 cells/sec (short hop arc for step-ups, fall for drops) with a walk bob and arm swing. Deltas arriving during a turn are queued so moves play in order rather than teleporting.
- **Mining:** face the target block, swing the arm 2–3 times, the block flashes white, then disappears with a particle burst.
- **Placing:** arm reaches out, ghost block appears, pops to full scale with a dust puff.
- **Idle:** subtle hover/bob; busy robots show a small "thinking…" glyph above the head.

### State and networking

- `net.ts`: WebSocket client with auto-reconnect; on reconnect it gets a fresh `snapshot` (authoritative re-sync of world, robots, player state from server — the client adopts the server's player position on reconnect).
- `store.ts` (Zustand): world revision, player, robots, chat log, action feed, queue, current turn/step, selection, hotbar selection, connection status. Three.js subscribes to the store; React reads it.

### UI overlay (React, positioned over the canvas)

| Panel | Content |
|---|---|
| Crosshair (center) | `+` |
| Hotbar (bottom center) | 9 slots with icons + counts, selected highlight, block name popup |
| Prompt bar (bottom center, above hotbar) | Robot selector, text input, Send; opens with `Enter`; shows "queued — robot is busy" when applicable |
| Chat log (bottom left) | Player prompts, robot `say` messages, final replies |
| Robot inspector (left) | Selected robot: name, position, facing, tool tier, inventory, current activity, live step feed for its current turn |
| Queue bar (top) | Pending turns, current turn status, world revision, connection dot |
| Hint strip (top-left, fades) | Contextual hints: "Click to play · WASD move · Space jump · LMB break · RMB place · Enter to talk · V camera" and tool-needed warnings |

---

## 10. Repo layout

```
robotcraft/
  package.json                 (npm workspaces: shared, server, client)
  shared/src/
    constants.ts               world size, reaches, break times, starter kit, action budget defaults
    blocks.ts                  block + item registry (ids, letters, tiers, drops, break time)
    recipes.ts                 crafting recipes
    toolSchemas.ts             Zod schemas for the 7 tool arg shapes (+ JSON Schema export)
    protocol.ts                WS message + delta/event types
    index.ts
  server/src/                  (layout in §8)
  server/test/
    world.test.ts              each action: success, every error code, settle/falling, shared player/robot rules
    pathfind.test.ts           step rules, obstacles, long paths, occupied cells, player column blocked
    observation.test.ts        format, radius bounds, legend only for present blocks, PLAYERS line
    build.test.ts              player build validation: reach, adjacency, occupancy, tier, inventory, speed clamp
    fakeBrain.test.ts          full scripted turn through MCP → expected deltas/events
    runner.test.ts             loop with mocked Claude: budget, parallel calls, refusal, errors
  client/src/
    main.tsx  App.tsx
    game/
      GameView.ts              scene/renderer/camera/loop owner
      WorldRenderer.ts         chunk manager: dirty tracking, mesh rebuilds, atlas material
      ChunkMesher.ts           visible-face extraction for a 16³ chunk → BufferGeometry
      textures.ts              procedural 16×16 tiles → atlas CanvasTexture + UI icons
      PlayerController.ts      pointer lock, input map, physics, AABB collision, cameras
      Builder.ts               crosshair raycast, ghost preview, break progress, build_* messages
      RobotView.ts             robot group model + animation queue
      PlayerAvatar.ts          your visible body (third person / seen by others)
      effects.ts               particles, block pop, crack overlay, ghost preview
    state/
      store.ts  net.ts
    ui/
      Crosshair.tsx  Hotbar.tsx  PromptBar.tsx  ChatLog.tsx  RobotInspector.tsx  QueueBar.tsx
      ActionFeed.tsx  HintStrip.tsx
  data/                        sqlite file (gitignored)
```

---

## 11. Milestones and verification

### M0 — Island and player (walk around a real 3D world)

Build: workspace, `shared/constants.ts` + `blocks.ts`, terrain gen (128 × 48 × 128, spawn selection), WS gateway with deflate snapshot, `GameView` + `ChunkMesher`/`WorldRenderer` + atlas textures, `PlayerController` (pointer lock, physics, AABB collision, jump, first/third person, avatar, void respawn), `player_state` reporting + server sanity checks.
**Done when:** `npm run dev` opens the browser standing on the seeded 128 × 128 island, 60 fps while walking and sprinting across it, jumping onto a one-block ledge works, you can't walk through hills, falling off the edge respawns you, `V` shows your avatar in third person, and reconnecting re-syncs.

### M1 — Building system

Build: hotbar + starting kit + inventory UI, DDA targeting + block outline, ghost preview with validity tint, break progress + crack overlay + tool-tier rule + particles, `build_place`/`build_break` with server validation in `WorldSim` (shared rules), inventory deltas, persistence of player/world edits.
**Done when:** you can place and break blocks like Minecraft — can't place a floating block, a block inside yourself/an adjacent robot, or beyond 5 blocks; stone won't break bare-handed, stone breaks in 1.5 s with the wood pickaxe; breaking a block under a placed block drops both; hotbar counts update; restarting the server restores every edit, your position, and your inventory; `build.test.ts` covers every rule.

### M2 — Robots: sim, MCP, fake brain

Build: `WorldSim` robot actions + pathfinding, observation (incl. `PLAYERS`), MCP server on `InMemoryTransport`, `scriptedBrain`, robot spawning next to the player, robot rendering + animations, selection (click robot in 3D), inspector, chat, action feed.
**Done when:** `npm run dev:fake` plays a scripted plan end-to-end next to the player — walk to a tree, `mine` 3 logs (tree disappears, inventory grows), `craft` planks, `place` 2 planks — with all animations, and `npm test` is green. Player edits made while the scripted turn runs are respected by the robot's next call.

### M3 — Real Claude runner

Build: runner loop, prompt builder, tool conversion, streaming turn events, budget + forced summary, caching, refusal/fallback handling, error handling, token accounting; prompt bar wired to real prompts.
**Done when:** typing *"Chop the nearest tree and turn the logs into planks"* for robot_1 completes in the 3D view in ≤ 10 actions; the inspector shows steps live; the `turns` row shows `cache_read_input_tokens > 0` on later steps; an impossible prompt (*"mine the bedrock"*) ends with an honest reply instead of looping; pulling the API key mid-turn produces a clean error reply, not a stuck lock.

### M4 — Multiple robots, queue, persistence

Build: 3 robots, turn scheduler with FIFO queue + queue bar, SQLite snapshot/events/turn rows, reload resumes world + player state, event-log replay on boot.
**Done when:** prompts sent to robot_1 and robot_2 while busy run strictly in order; a second prompt to robot_1 uses the inventory from the first; restarting the server restores the exact world, player position/inventory, robot positions, and inventories; the chat/action feed reflects the restored state.

### M5 — Playability polish

Build: better textures, ambient occlusion, sounds (optional), follow/focus camera, richer recipes/tiers if needed, README with run + design notes, `node scripts/smoke-ws.mjs` smoke.

### Verification summary

| Check | Command / method |
|---|---|
| Unit + integration tests | `npm test` (Vitest, no network, no cost) |
| World + player + building | `npm run dev`, manual checklist from M0/M1 "done when" |
| Full robot loop without LLM | `npm run dev:fake` + `fakeBrain.test.ts` |
| Real LLM smoke (costs a few cents) | `ANTHROPIC_API_KEY=... npm run dev` + `node scripts/smoke-ws.mjs` — one real prompt: asserts turn ends, actions ≤ budget, `cache_read_input_tokens > 0` on step 2+, valid final reply |
| Spend & cache health | Server log line per turn + `turns` table: tokens in/out, cache_read, actions_used, ms |

---

## 12. Guardrails, limits, and out of scope

**Guardrails:** all mutations validated server-side for both actors; the LLM never touches files/shell/network — only the 7 game tools; player prompt text goes only into user messages (never system), and worst-case injection can only cause legal in-game actions; player `build_*` messages re-validate reach, adjacency, occupancy, tool tier, and inventory, and `player_state` is sanity-clamped, so the client can't inject blocks; action budget + iteration cap + daily turn cap bound cost; tool results capped in size; one robot turn at a time removes races.

**Out of scope for v1** (designed so they can be added later): player crafting UI (workbench), smelting/furnace, item durability, hunger/health, combat/mobs, sand/gravel gravity, water, day/night, multiplayer with several human players, blueprint "build this structure" tools, `drop`/`pickup` item handoff, cross-turn robot memory, remote-HTTP MCP for external agents, multiple worlds, undo, creative-mode toggle, sound.

---

## 13. Decisions to confirm before building

1. **Player view:** first-person default with `V` toggling third person (recommended, Minecraft-like) — or always third person?
2. **Building mode:** survival-flavored with a starting kit (`wood_pickaxe ×1, planks ×32, cobblestone ×32, dirt ×16`), hold-to-break timing, drops auto-collected into inventory, no player crafting UI in v1 (recommended) — or a creative-style palette with infinite blocks and instant break? (A config switch `BUILD_MODE=survival|creative` is cheap if you want both.)
3. **World size & numbers:** 128 × 48 × 128 world, 3 robots, 100 actions/turn, 8 steps/move, effort `medium` — all config; pick what feels right for the first playtest.
4. **Stack & model:** TypeScript monorepo with Three.js in the browser and `claude-opus-5-5` as the default robot brain (as in v0.1).

---

## 14. Update — blueprint proof: the Cathedral of the Block

An experiment tested why LLM-driven robots build poorly (small 3×3 huts) even though the same models can design rich structures when given a global plan. The result is a real-scale Gothic cathedral map (1 block = 1 m, 91 × 60 m footprint, vault crown 38 m, twin spires to 78 m with crosses at 85 m, crossing flèche and cross to 102 m) generated from a single deterministic blueprint, now the default save in the workspace, plus ten decorative blocks (ashlar, limestone, slate, gold, five stained-glass colours).

- **Map and screenshots:** [`docs/cathedral-map.md`](cathedral-map.md) and `docs/cathedral/*.png`.
- **Blueprint:** `robotcraft/server/src/world/cathedral.ts` (~1,400 lines of parametric sections: pointed arches, rose-window painter, vaults, flyers, spires, chapels) driven into a 128 × 128 × 160 world by `npm run map:cathedral` (`robotcraft/scripts/build-cathedral.ts`).
- **Proof point:** the same design ability is unusable with the current robot interface — an `observe` window of radius ≤ 4, 1-block `place` actions, 100 actions per turn, fresh context per prompt, no design artifact. Building this cathedral block-by-block through today's tools would take hundreds of turns; the blueprint executes it in 30 ms.
- **Proposed direction (§6 of `cathedral-map.md`):** make a blueprint a first-class server object (named parts, validated architectural primitives); add free design tools (`design_set`, `design_validate`, `design_preview`, `design_status` diffing planned vs. built); add bulk, validated construction (`build(part)` / `place_batch` costing per block or per primitive); return global orthographic views and a plan-vs-built diff from observation; assign blueprint parts to teammates through `ask_robot`; persist the job across turns. Next step: a robot builds a one-bay chapel from its own blueprint.
- **Verification:** `npm test` (165 tests, 9 for the cathedral map incl. walkability and roof-coverage checks), `npm run typecheck`, `npm run build`, and the WebSocket smoke test on a fresh scratch server (SMOKE PASS).
