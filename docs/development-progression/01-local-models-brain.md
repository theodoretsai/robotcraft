# 01 — Local Open-Weight Models Brain & Compact Bot Skillset

**Branch:** `feat/local-models`  
**Date:** 2026-12-19  
**Status:** Implemented, iteratively QA'd, and unit-tested (191/191 tests passing)

---

## Part 1: Top-Level Overview & Architectural Decisions

### 1.1 Overview of Changes

RobotCraft previously depended on the Anthropic Claude API (`@anthropic-ai/sdk` with `claude-opus-5-5`) as its default robot brain, falling back to a scripted demo brain (`BRAIN=fake`) when no Anthropic credentials were present.

On `feat/local-models`, the default brain was replaced with a **model-agnostic local open-weight brain** (`BRAIN=local-models`) paired with a **shorter, structured skillset and tactical context** tailored for local inference runtimes:

| Area | Files | What changed |
|---|---|---|
| Compact skillset & tactical context | [`robotcraft/server/src/agent/skillset.ts`](../../robotcraft/server/src/agent/skillset.ts) | New `buildLocalSystemPrompt()` (~57% shorter than the Claude prompt) with explicit coordinate rules, tier-grouped block tables, 6 task playbooks, stop-when-done discipline, and error-recovery mappings; new `buildLocalFirstUserMessage()` + mid-turn `observe`/`inventory` enrichment adding `CRAFTABLE NOW` and parsed `VISIBLE TARGETS` `(x,y,z)` hints. |
| Local models HTTP client | [`robotcraft/server/src/agent/localModels.ts`](../../robotcraft/server/src/agent/localModels.ts), [`robotcraft/server/src/agent/tools.ts`](../../robotcraft/server/src/agent/tools.ts) | Zero-dependency OpenAI-compatible `/chat/completions` client over Node 24 `fetch` with per-request timeouts, `toOpenAiTools()`, multi-format fallback tool-call parser, closed & unclosed `<think>` stripping, malformed-JSON recovery, native `/api/tags` + `/api/pull` helpers, and health probe. |
| Turn runner, config & gateway | [`robotcraft/server/src/agent/runner.ts`](../../robotcraft/server/src/agent/runner.ts), [`robotcraft/server/src/config.ts`](../../robotcraft/server/src/config.ts), [`robotcraft/server/src/contracts.ts`](../../robotcraft/server/src/contracts.ts), [`robotcraft/server/src/game/gateway.ts`](../../robotcraft/server/src/game/gateway.ts), [`robotcraft/server/src/index.ts`](../../robotcraft/server/src/index.ts) | Added `runLocalModelTurn()` with automatic `<tool_call>` prompt-mode fallback, 1-shot `max_tokens` recovery, oscillation/zero-progress loop guards, and `ask_robot` delegation; defaulted `BRAIN` to `"local-models"` while keeping `fake` and optional `claude`; added live WebSocket model switching & pulling. |
| Client HUD | [`robotcraft/client/src/ui/ModelPicker.tsx`](../../robotcraft/client/src/ui/ModelPicker.tsx), [`robotcraft/client/src/ui/QueueBar.tsx`](../../robotcraft/client/src/ui/QueueBar.tsx), [`robotcraft/client/src/state/store.ts`](../../robotcraft/client/src/state/store.ts), [`robotcraft/client/src/state/net.ts`](../../robotcraft/client/src/state/net.ts), [`robotcraft/shared/src/protocol.ts`](../../robotcraft/shared/src/protocol.ts) | Added top-right `🧠` model picker & puller popover with live progress and auto-close on Escape / outside-click / pointer lock. |
| Tests & docs | [`robotcraft/server/test/localModels.test.ts`](../../robotcraft/server/test/localModels.test.ts), [`docs/local-models.md`](../local-models.md), [`docs/pr/local-models.md`](../pr/local-models.md), [`robotcraft/README.md`](../../robotcraft/README.md) | Added 26 unit & regression tests; wrote RAM-tiered local model guide and PR review summary. |

### 1.2 Key Architectural Decisions

1. **OpenAI-compatible HTTP over native `fetch` (zero new SDK dependencies):** One client works across Ollama (`:11434/v1`), vLLM (`:8000/v1`), `llama-server` (`:8080/v1`), and LM Studio (`:1234/v1`).
2. **Default to `BRAIN=local-models` while retaining `fake` and `claude`:** Cloud-free local default without breaking the 165 existing tests or offline scripted demos.
3. **Separate compact skillset (`skillset.ts`):** Cut static prompt length from **9,005 chars (1,565 words)** to **3,895 chars (633 words)** (~43%) while encoding explicit coordinate math, 6 micro-playbooks, and pre-digested resource/crafting hints.
4. **Defensive local-runtime normalization & automatic prompt-mode fallback:** Handles string/object args, malformed JSON, `<tool_call>`, `name[ARGS]{...}`, `[TOOL_CALLS]`, fenced JSON, unclosed `<think>` blocks, `max_tokens` cutoffs, and Ollama HTTP 400 `"does not support tools"` seamlessly.
5. **Non-blocking startup probe + auto-selection:** Never blocks boot when Ollama isn't running yet, and auto-selects an installed model if no explicit model env var is pinned.

---

## Part 2: Weaknesses & Considerations for Improvements

1. **Hardware variability:** Model performance depends heavily on available RAM/VRAM (documented with concrete tiers in [`docs/local-models.md`](../local-models.md)).
2. **Non-streaming completions:** Awaits full JSON per step; adding SSE streaming (`stream: true`) would improve perceived responsiveness on slower machines.
3. **Orchestration duplication in `runner.ts`:** `runLocalModelTurn` and `runClaudeTurn` duplicate turn lifecycle boilerplate; extracting a shared `BrainAdapter`-based runner is a worthwhile follow-up.
4. **Long-turn context growth:** Compacting superseded `observe` results in history would help models configured with smaller `num_ctx` windows (8k–16k).
5. **Ephemeral HUD model choice & pull cancellation:** Persisting the selected model in SQLite and adding a Cancel button for in-flight pulls in `ModelPicker.tsx` would polish the UX further.
6. **Live behavioral eval harness:** Unit tests verify protocol and edge-case mechanics with mocks; an opt-in headless `WorldSim` eval suite against live local models would quantify task success across model releases.
7. **Single-block building ceiling:** As noted in [`docs/cathedral-map.md`](../cathedral-map.md), bulk/blueprint construction primitives would unlock much larger builds for local models than prompt tuning alone.
