# Running RobotCraft with Local Open-Weight Models (`BRAIN=local-models`)

RobotCraft runs **locally by default** using open-weight models served via **Ollama** (or any OpenAI-compatible runtime such as **vLLM**, **`llama-server`**, or **LM Studio**)—no cloud API key required.

---

## 1. Quick Start (Ollama)

1. Install and start [Ollama](https://ollama.com).
2. Pull a model matched to your system RAM (see the table below), for example:
   ```bash
   ollama pull gemma4:26b
   ```
3. Start RobotCraft:
   ```bash
   cd robotcraft
   npm install
   npm run dev
   ```
4. Open **http://localhost:5173**.
   - Click the **`🧠` model chip** in the top-right corner of the HUD to switch between any locally installed Ollama model or **pull a new Ollama model by name** without restarting the server.
   - If you do not pin `LOCAL_MODELS_MODEL` and the default model is not installed locally, the server automatically selects an installed Ollama model on boot.

---

## 2. Recommended Models by System RAM

RobotCraft runs a 3D WebGL browser client alongside your local LLM. Leave **6–10 GB of headroom** for your OS, browser, and KV cache so the model stays in unified RAM / VRAM without swapping.

> **Tip:** Mixture-of-Experts (**MoE**) models (e.g. `26B-A4B`, `30B-A3B`, `35B-A3B`) are the best fit for interactive RobotCraft play: they deliver large-model spatial reasoning while activating only 3–4B parameters per token, making robot turns 2–3× faster than similarly sized dense models.

| Total System RAM (or VRAM) | Safe Model Weight Budget | Top Recommended Models (Ollama) | Footprint (Q4) | Tool Calling | Notes |
|---|---|---|---|---|---|
| **8 GB** | ≤ 4–5 GB | `qwen3.5:4b`, `gemma4:e4b`, `llama3.2` (3B) | ~2.0–4.7 GB | Native `tools` | Fast and playable on base laptops; best for simple tasks (chopping trees, crafting basic tools, short walks). |
| **16 GB** | ≤ 8–10 GB | `qwen3.5:9b`, `gemma4:12b`, `ministral-3:8b`, `llama3.1:8b` | ~5.0–8.0 GB | Native `tools` | Strong everyday balance; reliable multi-step harvesting and crafting with snappy turn speed. |
| **24–36 GB** *(e.g. Apple M3/M4 Pro 36 GB)* | ≤ 16–20 GB | **`gemma4:26b`** *(26B-A4B MoE, recommended)*, `qwen3:30b` *(30B-A3B MoE)*, `ministral-3:14b`, `devstral-small-2` *(24B)* | ~9.1–19 GB | Native `tools` + `thinking` | Sweet spot for interactive play. `gemma4:26b` (16 GB, 4B active) and `qwen3:30b` (19 GB, 3B active) combine strong planning with very fast token generation while keeping WebGL smooth. |
| **48–64 GB** | ≤ 30–40 GB | `qwen3.5:35b` *(35B-A3B MoE)*, `gemma4:31b` *(dense)*, `deepseek-r1:32b` | ~20–24 GB | Native `tools` + `thinking` | Room for large context windows (`LOCAL_MODELS_NUM_CTX=32768`) and strong multi-step building/delegation. |
| **96 GB+ / Dedicated GPU Server** | 50 GB+ | `qwen3.5:122b` *(MoE)*, `llama3.3:70b`, `NemoChonk-Nano-95B-A7B-Preview` *(via vLLM)* | ~42–81 GB | Native `tools` + `thinking` | Near-frontier local reasoning and complex multi-robot builds; best served via Ollama or vLLM with prefix caching. |

### Non-Tool-Template Models Also Work
Models that do not support Ollama's native `tools` API (such as `gemma2:latest`, `llama3:latest`, or older fine-tunes) are **still supported**: on the first HTTP 400 `"does not support tools"` response, RobotCraft automatically switches that model to a compact `<tool_call>` prompt protocol and caches the setting for future turns.

---

## 3. Using Other Local Runtimes (vLLM, `llama-server`, LM Studio)

Any server exposing an OpenAI-compatible `/v1/chat/completions` endpoint works out of the box:

```bash
# Ollama (default: http://localhost:11434/v1)
LOCAL_MODELS_MODEL=gemma4:26b npm run dev

# vLLM (default port 8000)
LOCAL_MODELS_BASE_URL=http://localhost:8000/v1 \
LOCAL_MODELS_MODEL=<served-model-id> \
npm run dev

# llama.cpp (llama-server on port 8080)
LOCAL_MODELS_BASE_URL=http://localhost:8080/v1 \
LOCAL_MODELS_MODEL=<model-name> \
npm run dev

# LM Studio (port 1234)
LOCAL_MODELS_BASE_URL=http://localhost:1234/v1 \
LOCAL_MODELS_MODEL=<loaded-model-id> \
npm run dev
```

---

## 4. How RobotCraft Compensates for Smaller Local Models

1. **Compact Skillset (`server/src/agent/skillset.ts`)**
   - Reduces the static system prompt by **57%** (3,895 chars / 633 words vs. 9,005 chars / 1,565 words in the cloud prompt) by removing player-only fields (`breakTime`) and grouping blocks dynamically by required tool tier.
   - Includes explicit coordinate conventions (`feet y`, `head y+1`, `floor y-1`; mine `L@y` at `y`, place on top at `y+1`), **6 task playbooks** (`EXPLORE`, `HARVEST WOOD`, `UPGRADE TOOLS`, `MINE STONE/ORE`, `BUILD`, `RECOVER FROM ERRORS`), and a strict stop-when-done discipline rule.
2. **Pre-Digested Tactical Context (Start + Mid-Turn)**
   - Both the initial user message and mid-turn `observe` / `inventory` tool responses automatically compute `CRAFTABLE NOW` (recipes + max batch counts) and `VISIBLE TARGETS` (exact `(x, y, z)` coordinates parsed from the ASCII surface grid).
3. **Resilient Multi-Format Parsing & Guards (`server/src/agent/localModels.ts`, `runner.ts`)**
   - Parses OpenAI `tool_calls`, `<tool_call>` XML, Tekken `name[ARGS]{...}`, `[TOOL_CALLS]` JSON, and fenced/standalone JSON matching allowed MCP tool names, with safe integer-string coercion (`"65"` → `65`).
   - Strips both closed and truncated unclosed `<think>` blocks, recovers from single `max_tokens` cutoffs, enforces per-request timeouts, detects oscillation failure loops, and caps consecutive zero-progress calls.

---

## 5. Configuration Reference

| Variable | Default | Meaning |
|---|---|---|
| `BRAIN` | `local-models` | `local-models` (default; aliases `local`/`ollama`), `fake` (scripted offline demo), or `claude` (optional cloud API) |
| `LOCAL_MODELS_BASE_URL` | `http://localhost:11434/v1` | Local OpenAI-compatible server URL (also checks `OLLAMA_BASE_URL`, `OLLAMA_HOST`) |
| `LOCAL_MODELS_MODEL` | `gemma4:26b` | Model tag/ID (also checks `OLLAMA_MODEL`, `ROBOT_MODEL`; auto-picks an installed model if unset) |
| `LOCAL_MODELS_API_KEY` | *(empty)* | Optional bearer token if the endpoint requires authentication (also checks `OLLAMA_API_KEY`) |
| `LOCAL_MODELS_TEMPERATURE` | `0.2` | Sampling temperature (`0`–`2`; also checks `OLLAMA_TEMPERATURE`) |
| `LOCAL_MODELS_MAX_TOKENS` | `8192` | Max output tokens per completion call (also checks `OLLAMA_MAX_TOKENS`) |
| `LOCAL_MODELS_TIMEOUT_MS` | `180000` | Per-request timeout in ms (also checks `OLLAMA_TIMEOUT_MS`) |
| `LOCAL_MODELS_NUM_CTX` | *(runtime default)* | Optional Ollama context window override (`options.num_ctx`; also checks `OLLAMA_NUM_CTX`) |
| `LOCAL_MODELS_REASONING_EFFORT` | *(unset)* | Optional `low` / `medium` / `high` / `max` passed as `reasoning_effort` (also checks `OLLAMA_REASONING_EFFORT`) |
