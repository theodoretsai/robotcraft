# 02 — Generalizing to Any Open-Source Model + Kaizen QA Hardening

**Branch:** `feat/local-models`  
**Date:** 2026-12-19  
**Builds on:** [`01-local-models-brain.md`](./01-local-models-brain.md)

---

## 1. Overview & Architectural Decisions

1. **Universal Ollama & OpenAI-compatible support (`server/src/agent/localModels.ts`):**
   - Consolidated into a single model-agnostic `local-models` brain (`BRAIN=local-models`, `LOCAL_MODELS_*` and `OLLAMA_*` env vars).
   - Multi-format tool-call parser supporting native OpenAI `tool_calls`, `<tool_call>` XML, Tekken `name[ARGS]{...}`, `[TOOL_CALLS]`, and fenced/standalone JSON with safe numeric-string coercion.
   - Automatic `<tool_call>` prompt-mode fallback when a model returns HTTP 400 `"does not support tools"`, batching tool results + summary prompts into a single `user` message to guarantee strict `user`/`assistant` role alternation.
2. **Live model discovery, switching & pulling (`ModelPicker.tsx`, `gateway.ts`, `index.ts`):**
   - Queries Ollama `GET /api/tags` (with `/v1/models` fallback) and streams `POST /api/pull` NDJSON progress to all connected clients via `brain_status`.
   - Canonicalizes model names across casing / `:latest` tags and aborts in-flight pulls on server shutdown.
3. **Kaizen QA fixes from live gameplay logs:**
   - Raised `DEFAULT_LOCAL_MODELS_MAX_TOKENS` from `4096` to `8192` and added a 1-shot `max_tokens` recovery nudge after observing thinking-model truncation in live gameplay.
   - Enriched mid-turn `observe` and `inventory` results with `VISIBLE TARGETS` and `craftable_now`.
   - Fixed unclosed `<think>` leakage on truncated completions, added turn-wide oscillation failure detection + 10-call zero-progress cap, added `LOCAL_MODELS_TIMEOUT_MS` (default 180s), and fixed `ModelPicker` auto-close on outside clicks / pointer lock.

---

## 2. Weaknesses & Future Improvements

- **Prompt-mode reliability on tiny/uncalibrated models:** Very small (<4B) models without tool fine-tuning may still produce loose JSON; adding a lightweight JSON repair pass and per-model compatibility indicators in the HUD would help.
- **Mid-pull cancellation UI & model persistence:** Expose an abort button in `ModelPicker.tsx` and persist the last selected model in SQLite across restarts.
- **Per-robot model assignment:** Currently Rusty, Bolt, and Pip share one active model; per-robot overrides would enable side-by-side local model comparisons on high-RAM machines.
