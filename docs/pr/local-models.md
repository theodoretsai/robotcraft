# PR Summary: Local Open-Weight Models Brain (`BRAIN=local-models`) + Live Ollama Switcher

**Branch:** `feat/local-models` → `main`  
**User & RAM Guide:** [`docs/local-models.md`](../local-models.md)  
**Progression Notes:** [`docs/development-progression/`](../development-progression/)

---

## Problem

1. **Hard dependency on the Claude cloud API:** Out of the box, RobotCraft required Anthropic credentials (`ANTHROPIC_API_KEY` or `ant auth login`) for real robot behavior and fell back to a fixed scripted demo (`BRAIN=fake`) otherwise. Developers could not run RobotCraft locally with open-weight models (Ollama, vLLM, `llama-server`, LM Studio).
2. **Verbose cloud-tuned prompt hurts local models:** The existing `buildSystemPrompt()` (~9,005 chars / 1,565 words) includes player-only mechanics (`breakTime`), verbose block-by-block prose, and raw ASCII surface grids without tactical pre-digestion—leading smaller/local models to misalign coordinates, miscalculate crafting inputs, or burn tokens in retry loops.
3. **Heterogeneous local model ecosystems:** Open-source models available via Ollama vary widely in tool-calling support—some emit standard OpenAI `tool_calls`, some emit raw text formats (`<tool_call>`, `name[ARGS]{...}`, `[TOOL_CALLS]`), and others return HTTP 400 (`does not support tools`). Switching or pulling models also required restarting the server.

---

## Implementation

### 1. Model-Agnostic Local Client (`robotcraft/server/src/agent/localModels.ts`)
- Implemented a zero-dependency OpenAI-compatible HTTP client over Node 24's built-in `fetch` (`POST {baseUrl}/chat/completions`) with configurable `LOCAL_MODELS_*` / `OLLAMA_*` env vars and per-request timeouts (`AbortSignal.any`, default 180s).
- Added multi-format tool-call parsing (`parseFallbackToolCalls`) covering:
  - Structured OpenAI `message.tool_calls` (string or object arguments)
  - XML `<tool_call>...</tool_call>`
  - Tekken `name[ARGS]{...}` and classic `[TOOL_CALLS] [...]`
  - Fenced or standalone JSON matching allowed MCP tool names, with safe integer-string coercion (`"65"` → `65`).
- Added `<think>` stripping for both closed and truncated unclosed reasoning traces so internal monologues never leak into player chat.
- Added native Ollama management helpers: `listLocalModels` (`GET /api/tags` with `/v1/models` fallback), `findListedModelName`, `checkLocalModelsHealth`, and `pullLocalModel` (`POST /api/pull` NDJSON progress stream).

### 2. Compact Skillset & Pre-Digested Tactical Context (`robotcraft/server/src/agent/skillset.ts`)
- Added `buildLocalSystemPrompt()` dynamically generated from `shared` registries—**57% shorter** (3,895 chars / 633 words vs. 9,005 chars / 1,565 words)—with explicit body/map height rules (`feet y`, `head y+1`, `floor y-1`), tier-grouped blocks, 6 procedural playbooks, an error-code recovery table, and stop-when-done discipline.
- Added `buildLocalFirstUserMessage()` plus mid-turn enrichment in `runner.ts` (`observe` → `VISIBLE TARGETS: (x,y,z)`, `inventory` → `craftable_now`).

### 3. Runner, Config & Automatic Prompt-Mode Fallback (`runner.ts`, `config.ts`, `contracts.ts`, `tools.ts`)
- Added `runLocalModelTurn()` supporting the full MCP tool loop, `ask_robot` teammate delegation, action budgets, and forced summaries (`toolChoice: "none"` omits `tools` for runtime compatibility).
- Added **automatic prompt-mode fallback**: when Ollama returns HTTP 400 (`does not support tools`), caches the model as prompt-mode, appends a compact `<tool_call>` protocol to the system prompt, batches tool results + any summary prompt into a single `user` message (preserving strict `user`/`assistant` alternation), and retries transparently.
- Added reliability guards: 1-shot `max_tokens` recovery nudge for thinking models, turn-wide failure-count map catching 2-step oscillation loops, and a 10-call consecutive zero-progress cap.
- Made `BRAIN=local-models` the default (aliases `local`/`ollama`) while keeping `BRAIN=fake` (`npm run dev:fake`) and optional `BRAIN=claude` (`npm run dev:claude`) intact.

### 4. Live Model Switching & Pulling in Protocol, Gateway & HUD (`protocol.ts`, `gateway.ts`, `index.ts`, `ModelPicker.tsx`, `QueueBar.tsx`, `store.ts`, `net.ts`, `styles.css`)
- Extended the WebSocket protocol with `BrainStatus` (on `snapshot` and `brain_status` broadcasts), `model_list`, and `model_set`.
- Added live model listing, canonical-name switching, serialized `/api/pull` streaming with throttled progress updates, auto-selection of an installed local model on boot if no model env var is pinned, and graceful pull cancellation on `SIGINT`/`SIGTERM`.
- Added a compact `🧠` model chip & popover (`ModelPicker.tsx`) in the top-right HUD that auto-closes on Escape, outside clicks, and pointer lock.

### 5. Documentation & Tests
- Added [`docs/local-models.md`](../local-models.md) with a RAM-tiered model recommendation matrix (8 GB → 96 GB+) and multi-runtime setup instructions.
- Added 26 unit & regression tests in [`robotcraft/server/test/localModels.test.ts`](../../robotcraft/server/test/localModels.test.ts) and updated [`robotcraft/README.md`](../../robotcraft/README.md).

---

## Result

- **Tests:** **191 / 191** Vitest tests pass across all 8 test files (165 existing + 26 new `local-models` tests).
- **Typecheck & Build:** `npm run typecheck` (`shared`, `server`, `client`) and `npm run build` pass with zero errors.
- **Live Verification (Apple M3 Pro, 36 GB RAM, Ollama 0.40.24):**
  - Verified native structured tool calling with **`gemma4:26b`** (16 GB, 26B-A4B MoE): harvested 3 logs from a tree and executed clean 1-action greetings with KV-cache hits.
  - Verified Tekken `name[ARGS]{...}` fallback parsing with **`ministral-3:14b`**: executed multi-step MCP tool loops cleanly.
  - Verified automatic `<tool_call>` prompt-mode fallback with **`gemma2:latest`** (which does not support Ollama's native `tools` API): transparently switched to prompt-mode and executed MCP actions without errors.
  - Verified live model switching over WebSocket (`model_set`) updating connected clients immediately without restart.

---

## Potential Issues / TODOs

1. **Orchestration duplication in `runner.ts`:** `runLocalModelTurn` and `runClaudeTurn` share ~150 lines of MCP/delegation/pacing boilerplate. Refactoring into a single `runAgentTurn` with a `BrainAdapter` interface is a clean next step.
2. **Non-streaming local completions:** `createLocalModelsClient` awaits the full JSON completion per step. Adding SSE streaming (`stream: true`) would give live HUD progress during slow cold loads or long reasoning traces.
3. **Long-turn context compaction:** On 100-action turns, old `observe` maps accumulate in `messages[]`. Collapsing superseded `observe` outputs to 1-line summaries would help models running at smaller Ollama `num_ctx` settings (e.g., 8k–16k).
4. **No HUD cancel button for active pulls:** `pullLocalModel` supports `AbortSignal` and aborts cleanly on server shutdown, but exposing a Cancel button in `ModelPicker.tsx` would let users abort large downloads from the browser.
5. **Runtime model choice is in-memory only:** Switching models via the HUD resets back to the env/default model if the server restarts; persisting the last selected model in SQLite (or a small settings table) would preserve user selection across restarts.
6. **Live behavioral eval suite:** All automated CI tests use mocked OpenAI responses. Adding an opt-in headless `WorldSim` benchmark script (`scripts/eval-local-models.ts`) would make comparing new Ollama models quantitative.
