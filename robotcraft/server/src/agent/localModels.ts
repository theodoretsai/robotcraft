/**
 * Model-agnostic local open-weight LLM client for Ollama and any other
 * OpenAI-compatible local runtime (vLLM, llama-server, LM Studio).
 *
 * Works with any open-source model retrievable through Ollama:
 *  1. Native OpenAI-compatible tool calling (`tools` + `tool_calls`), handling
 *     string or object arguments and coercing common integer-string slips.
 *  2. Multi-format text tool-call parsing when a local runtime returns tool
 *     calls inside `message.content`:
 *       - XML `<tool_call>{"name": ..., "arguments": ...}</tool_call>`
 *       - Tekken / v11 `[TOOL_CALLS]?name[ARGS]{...}`
 *       - Classic `[TOOL_CALLS] [{"name": ..., "arguments": ...}]`
 *       - Generic JSON / fenced JSON matching known MCP tool names
 *  3. Automatic Prompt-Mode Tool Calling fallback: when a local model does not
 *     support Ollama's native `tools` API (HTTP 400 "does not support tools"),
 *     transparently switches to a compact `<tool_call>` prompt protocol and
 *     caches that mode per model.
 *  4. Native Ollama model discovery (`GET /api/tags` with `/v1/models` fallback)
 *     and live model pulling (`POST /api/pull` NDJSON stream).
 */
import type { LocalModelEntry } from "shared";
import type { TokenUsage } from "../contracts.ts";

export const DEFAULT_LOCAL_MODELS_BASE_URL = "http://localhost:11434/v1";
export const DEFAULT_LOCAL_MODELS_MODEL = "gemma4:26b";
export const DEFAULT_LOCAL_MODELS_TEMPERATURE = 0.2;
export const DEFAULT_LOCAL_MODELS_MAX_TOKENS = 8192;
export const DEFAULT_LOCAL_MODELS_TIMEOUT_MS = 180_000;

export class LocalModelsConnectionError extends Error {
  readonly baseUrl: string;

  constructor(message: string, baseUrl: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "LocalModelsConnectionError";
    this.baseUrl = baseUrl;
  }
}

export class LocalModelsApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body = "") {
    super(message);
    this.name = "LocalModelsApiError";
    this.status = status;
    this.body = body;
  }
}

export interface OpenAiToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiChatCompletion {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: unknown;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

export interface LocalModelsClient {
  createChatCompletion(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OpenAiChatCompletion>;
}

export interface CreateLocalModelsClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Normalize an OpenAI-compatible base URL. Accepts either full `/v1` URLs
 * (`http://localhost:11434/v1`) or bare host URLs (`http://localhost:11434`
 * or `127.0.0.1:11434`).
 */
export function normalizeBaseUrl(raw: string | undefined): string {
  let trimmed = (raw ?? DEFAULT_LOCAL_MODELS_BASE_URL).trim();
  if (!trimmed) return DEFAULT_LOCAL_MODELS_BASE_URL;
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  trimmed = trimmed.replace(/\/+$/, "");
  if (!/\/v\d+$/i.test(trimmed)) {
    trimmed = `${trimmed}/v1`;
  }
  return trimmed;
}

/** Derive the native Ollama API root from an OpenAI-compatible `/v1` base URL. */
export function ollamaRootUrl(baseUrl: string): string {
  return normalizeBaseUrl(baseUrl).replace(/\/v\d+$/i, "");
}

function extractErrorMessage(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (parsed.error && typeof parsed.error === "object") {
      const msg = (parsed.error as { message?: unknown }).message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
  } catch {
    /* fall through to plain text */
  }
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
}

/** True when a server error indicates the model does not support native `tools`. */
export function isToolsUnsupportedError(err: unknown): boolean {
  if (!(err instanceof LocalModelsApiError)) return false;
  if (err.status !== 400 && err.status !== 422 && err.status !== 500) return false;
  return /does not support tools|tool[s\s_-]+(use|calling)?\s*(is\s*)?(not|un)\s*supported|unsupported.*tool/i.test(
    `${err.message} ${err.body}`,
  );
}

/** Create an OpenAI-compatible HTTP client for Ollama or any local model server. */
export function createLocalModelsClient(opts: CreateLocalModelsClientOptions = {}): LocalModelsClient {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const apiKey = opts.apiKey?.trim() || "";
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_LOCAL_MODELS_TIMEOUT_MS;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  return {
    async createChatCompletion(
      body: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<OpenAiChatCompletion> {
      const url = `${baseUrl}/chat/completions`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const timeoutController = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, timeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutController.signal])
        : timeoutController.signal;

      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: combinedSignal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (signal?.aborted) throw err;
        if (timedOut) {
          throw new LocalModelsConnectionError(
            `Local model request to ${baseUrl} timed out after ${Math.round(timeoutMs / 1000)}s.`,
            baseUrl,
            err,
          );
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new LocalModelsConnectionError(
          `Could not connect to local model server at ${baseUrl}: ${detail}`,
          baseUrl,
          err,
        );
      }

      let rawText: string;
      try {
        rawText = await res.text();
      } catch (err) {
        if (signal?.aborted) throw err;
        if (timedOut) {
          throw new LocalModelsConnectionError(
            `Local model response from ${baseUrl} timed out after ${Math.round(timeoutMs / 1000)}s.`,
            baseUrl,
            err,
          );
        }
        throw new LocalModelsConnectionError(
          `Failed reading response from ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
          baseUrl,
          err,
        );
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        throw new LocalModelsApiError(res.status, extractErrorMessage(res.status, rawText), rawText);
      }

      try {
        return JSON.parse(rawText) as OpenAiChatCompletion;
      } catch {
        throw new LocalModelsApiError(res.status, "Local model server returned invalid JSON.", rawText);
      }
    },
  };
}

export interface LocalModelsHealthResult {
  reachable: boolean;
  modelAvailable?: boolean;
  availableModels: string[];
  modelEntries: LocalModelEntry[];
  error?: string;
}

/**
 * List available local models. Tries Ollama's native `GET /api/tags` first
 * (which returns rich size/quantization metadata), then falls back to the
 * OpenAI-compatible `GET /v1/models` endpoint for vLLM / llama-server / LM Studio.
 */
export async function listLocalModels(opts: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ reachable: boolean; models: LocalModelEntry[]; error?: string }> {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const root = ollamaRootUrl(baseUrl);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {};
  if (opts.apiKey?.trim()) headers.Authorization = `Bearer ${opts.apiKey.trim()}`;

  const tryFetch = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 2000);
    try {
      return await fetchFn(url, { method: "GET", headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Ollama native /api/tags
  try {
    const res = await tryFetch(`${root}/api/tags`);
    if (res.ok) {
      const json = (await res.json()) as {
        models?: Array<{
          name?: string;
          model?: string;
          size?: number;
          details?: { parameter_size?: string; quantization_level?: string };
        }>;
      };
      if (Array.isArray(json?.models)) {
        const models: LocalModelEntry[] = json.models
          .map((m) => {
            const name = (m?.name || m?.model || "").trim();
            if (!name) return null;
            const entry: LocalModelEntry = { name };
            if (typeof m.size === "number" && Number.isFinite(m.size)) entry.sizeBytes = m.size;
            if (typeof m.details?.parameter_size === "string" && m.details.parameter_size) {
              entry.parameterSize = m.details.parameter_size;
            }
            if (typeof m.details?.quantization_level === "string" && m.details.quantization_level) {
              entry.quantization = m.details.quantization_level;
            }
            return entry;
          })
          .filter((x): x is LocalModelEntry => x !== null);
        return { reachable: true, models };
      }
    }
  } catch {
    /* fall through to /v1/models */
  }

  // 2. Generic OpenAI-compatible /v1/models
  try {
    const res = await tryFetch(`${baseUrl}/models`);
    if (!res.ok) {
      return { reachable: false, models: [], error: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const models: LocalModelEntry[] = Array.isArray(json?.data)
      ? json.data
          .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
          .filter((id) => id.length > 0)
          .map((name) => ({ name }))
      : [];
    return { reachable: true, models };
  } catch (err) {
    return {
      reachable: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function findListedModelName(model: string, listedNames: string[]): string | null {
  const target = model.trim().toLowerCase();
  if (!target) return null;
  for (const id of listedNames) {
    const lower = id.toLowerCase();
    if (lower === target || lower === `${target}:latest` || `${lower}:latest` === target) {
      return id;
    }
  }
  return null;
}

export function isModelListed(model: string, listedNames: string[]): boolean {
  return findListedModelName(model, listedNames) !== null;
}

/**
 * Non-throwing startup & status probe verifying reachability and whether the
 * active model is available locally.
 */
export async function checkLocalModelsHealth(opts: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<LocalModelsHealthResult> {
  const listed = await listLocalModels(opts);
  if (!listed.reachable) {
    return {
      reachable: false,
      availableModels: [],
      modelEntries: [],
      error: listed.error,
    };
  }
  const availableModels = listed.models.map((m) => m.name);
  const modelAvailable =
    availableModels.length === 0 ? undefined : isModelListed(opts.model, availableModels);
  return {
    reachable: true,
    modelAvailable,
    availableModels,
    modelEntries: listed.models,
  };
}

export interface PullProgress {
  status: string;
  completed?: number;
  total?: number;
  percent?: number;
}

/**
 * Pull any open-source model from the Ollama library via `POST /api/pull`.
 * Streams NDJSON progress lines and resolves when Ollama reports completion.
 */
export async function pullLocalModel(opts: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  onProgress?: (p: PullProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const root = ollamaRootUrl(opts.baseUrl);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.apiKey?.trim()) headers.Authorization = `Bearer ${opts.apiKey.trim()}`;

  let res: Response;
  try {
    res = await fetchFn(`${root}/api/pull`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: opts.model, name: opts.model, stream: true }),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new LocalModelsConnectionError(
      `Could not connect to Ollama at ${root} to pull "${opts.model}": ${detail}`,
      root,
      err,
    );
  }

  if (!res.ok) {
    const raw = await res.text();
    throw new LocalModelsApiError(res.status, extractErrorMessage(res.status, raw), raw);
  }

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: { status?: unknown; error?: unknown; completed?: unknown; total?: unknown };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      throw new LocalModelsApiError(400, obj.error.trim(), trimmed);
    }
    const status = typeof obj.status === "string" ? obj.status : "pulling";
    const completed = typeof obj.completed === "number" && Number.isFinite(obj.completed) ? obj.completed : undefined;
    const total = typeof obj.total === "number" && Number.isFinite(obj.total) && obj.total > 0 ? obj.total : undefined;
    const percent =
      completed !== undefined && total !== undefined
        ? Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
        : undefined;
    opts.onProgress?.({ status, completed, total, percent });
  };

  if (!res.body) {
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) handleLine(line);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line);
    }
  }
  if (buffer.trim()) handleLine(buffer);
}

export interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  rawArguments: string;
  /** Non-empty if the model emitted malformed JSON arguments. */
  parseError?: string;
}

export interface LocalModelCallOptions {
  client: LocalModelsClient;
  model: string;
  messages: OpenAiMessage[];
  tools: OpenAiToolDef[];
  toolChoice?: "auto" | "none";
  /**
   * When true, omit `tools` from the API payload and rely on `<tool_call>`
   * prompt-mode parsing (for models that do not support Ollama's native `tools` API).
   */
  promptModeTools?: boolean;
  temperature?: number;
  maxTokens?: number;
  numCtx?: number;
  reasoningEffort?: "low" | "medium" | "high" | "max";
  signal?: AbortSignal;
  onThinking?: () => void;
}

export interface LocalModelCallResult {
  assistantMessage: OpenAiMessage;
  toolCalls: ParsedToolCall[];
  stopReason: string;
  text: string;
  usage: TokenUsage;
}

/**
 * Compact tool-calling addendum appended to the system prompt ONLY when a model
 * falls back to prompt-mode tool calling (when the runtime reports `does not support tools`).
 */
export function buildPromptModeToolsAddendum(tools: OpenAiToolDef[]): string {
  const sigs = tools
    .map((t) => {
      const props = (t.function.parameters?.properties ?? {}) as Record<string, { type?: string }>;
      const params = Object.entries(props)
        .map(([k, v]) => `${k}:${v?.type ?? "any"}`)
        .join(", ");
      return `- ${t.function.name}(${params})`;
    })
    .join("\n");

  return [
    "",
    "6. TOOL CALL FORMAT (REQUIRED)",
    "To call a tool, output one or more tags in this exact format:",
    '<tool_call>{"name":"tool_name","arguments":{...}}</tool_call>',
    "Allowed tools:",
    sigs,
    "Rules:",
    "- Use valid JSON inside <tool_call>...</tool_call> with integer coordinates where required.",
    "- Do NOT wrap <tool_call> in markdown code fences.",
    "- When the task is finished (or impossible), output NO <tool_call> tags — reply with 1-2 short sentences.",
  ].join("\n");
}

function toTokenCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Remove `<think>...</think>` blocks (including unclosed trailing `<think>...`) emitted by reasoning models. */
export function stripThinkingTags(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/<\/think>/gi, "")
    .trim();
}

const INTEGER_ARG_KEYS = new Set(["x", "y", "z", "radius", "count"]);

/**
 * Gently normalize common small-model argument slips (e.g. `"65"` -> `65`,
 * `65.0` -> `65`) for known integer tool parameters while leaving invalid
 * values untouched for Zod validation to report cleanly.
 */
function normalizeArgsObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (INTEGER_ARG_KEYS.has(k) && typeof v === "string" && /^-?\d+$/.test(v.trim())) {
      out[k] = Number.parseInt(v.trim(), 10);
    } else if (INTEGER_ARG_KEYS.has(k) && typeof v === "number" && Number.isFinite(v) && Number.isInteger(v)) {
      out[k] = Math.trunc(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parseArguments(raw: unknown): {
  args: Record<string, unknown>;
  rawArguments: string;
  parseError?: string;
} {
  if (raw === undefined || raw === null || raw === "") {
    return { args: {}, rawArguments: "{}" };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const norm = normalizeArgsObject(raw as Record<string, unknown>);
    return { args: norm, rawArguments: JSON.stringify(norm) };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { args: {}, rawArguments: "{}" };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const norm = normalizeArgsObject(parsed as Record<string, unknown>);
        return { args: norm, rawArguments: JSON.stringify(norm) };
      }
      return {
        args: {},
        rawArguments: trimmed,
        parseError: "Tool arguments must be a JSON object.",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "malformed JSON";
      return {
        args: {},
        rawArguments: trimmed,
        parseError: `Invalid JSON arguments: ${msg}`,
      };
    }
  }
  return {
    args: {},
    rawArguments: String(raw),
    parseError: "Tool arguments must be a JSON object.",
  };
}

function extractBalancedJson(text: string, startIdx: number): { slice: string; endIdx: number } | null {
  const startChar = text[startIdx];
  if (startChar !== "{" && startChar !== "[") return null;
  const endChar = startChar === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === startChar) {
      depth++;
    } else if (ch === endChar) {
      depth--;
      if (depth === 0) {
        return { slice: text.slice(startIdx, i + 1), endIdx: i };
      }
    }
  }
  return null;
}

function toToolCallFromObject(
  entry: unknown,
  index: number,
  allowedToolNames?: Set<string>,
): ParsedToolCall | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const obj = entry as {
    id?: unknown;
    name?: unknown;
    tool?: unknown;
    function?: { name?: unknown; arguments?: unknown; parameters?: unknown };
    arguments?: unknown;
    parameters?: unknown;
    args?: unknown;
    input?: unknown;
  };
  const rawName =
    typeof obj.name === "string"
      ? obj.name
      : typeof obj.tool === "string"
        ? obj.tool
        : typeof obj.function?.name === "string"
          ? obj.function.name
          : "";
  const name = rawName.trim();
  if (!name) return null;
  if (allowedToolNames && !allowedToolNames.has(name)) return null;

  const rawArgs =
    obj.arguments ??
    obj.parameters ??
    obj.args ??
    obj.input ??
    obj.function?.arguments ??
    obj.function?.parameters ??
    {};
  const parsedArgs = parseArguments(rawArgs);
  return {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `local_call_${index}`,
    name,
    args: parsedArgs.args,
    rawArguments: parsedArgs.rawArguments,
    ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError } : {}),
  };
}

/**
 * Multi-format fallback parser for open-source models that emit tool calls
 * inside `message.content` instead of structured OpenAI `message.tool_calls`:
 *  1. XML `<tool_call>...</tool_call>` (Qwen, Hermes, DeepSeek, prompt-mode fallback)
 *  2. Tekken / v11: `[TOOL_CALLS]?<name>[ARGS]{...}`
 *  3. Classic `[TOOL_CALLS] [{"name": ..., "arguments": ...}]`
 *  4. Fenced JSON or standalone JSON objects whose `name`/`tool` matches an allowed MCP tool
 */
export function parseFallbackToolCalls(
  content: string,
  allowedToolNames?: Set<string>,
): {
  toolCalls: ParsedToolCall[];
  cleanedText: string;
} {
  const withoutThink = stripThinkingTags(content);

  // 1. XML <tool_call>...</tool_call>
  if (/<tool_call>/i.test(withoutThink)) {
    const calls: ParsedToolCall[] = [];
    const cleaned = withoutThink
      .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (full, inner: string) => {
        const trimmed = inner.trim();
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const firstBrace = trimmed.search(/[{[]/);
          if (firstBrace >= 0) {
            const bal = extractBalancedJson(trimmed, firstBrace);
            if (bal) {
              try {
                parsed = JSON.parse(bal.slice);
              } catch {
                /* ignore */
              }
            }
          }
        }
        if (!parsed) return full;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        let added = 0;
        for (const item of items) {
          const tc = toToolCallFromObject(item, calls.length + 1, allowedToolNames);
          if (tc) {
            calls.push(tc);
            added++;
          }
        }
        return added > 0 ? "" : full;
      })
      .replace(/\s+/g, " ")
      .trim();
    if (calls.length > 0) return { toolCalls: calls, cleanedText: cleaned };
  }

  // 2. Tekken / v11 format: `name[ARGS]{...}` (with optional `[TOOL_CALLS]` prefix).
  if (withoutThink.includes("[ARGS]")) {
    const calls: ParsedToolCall[] = [];
    const removedSpans: Array<[number, number]> = [];
    const headerRe = /(?:\[TOOL_CALLS\]\s*)?([a-zA-Z_][a-zA-Z0-9_-]*)\s*\[ARGS\]\s*/gi;
    let searchFrom = 0;
    while (searchFrom < withoutThink.length) {
      headerRe.lastIndex = searchFrom;
      const match = headerRe.exec(withoutThink);
      if (!match) break;
      const name = match[1].trim();
      const jsonStart = match.index + match[0].length;
      const balanced = extractBalancedJson(withoutThink, jsonStart);
      if (!balanced || withoutThink[jsonStart] !== "{") {
        searchFrom = jsonStart;
        continue;
      }
      if (allowedToolNames && !allowedToolNames.has(name)) {
        searchFrom = balanced.endIdx + 1;
        continue;
      }
      const parsedArgs = parseArguments(balanced.slice);
      calls.push({
        id: `local_call_${calls.length + 1}`,
        name,
        args: parsedArgs.args,
        rawArguments: parsedArgs.rawArguments,
        ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError } : {}),
      });
      removedSpans.push([match.index, balanced.endIdx + 1]);
      searchFrom = balanced.endIdx + 1;
    }

    if (calls.length > 0) {
      let cleaned = "";
      let cursor = 0;
      for (const [start, end] of removedSpans) {
        cleaned += withoutThink.slice(cursor, start);
        cursor = end;
      }
      cleaned += withoutThink.slice(cursor);
      cleaned = cleaned.replace(/\[TOOL_CALLS\]/gi, "").replace(/\s+/g, " ").trim();
      return { toolCalls: calls, cleanedText: cleaned };
    }
  }

  // 3. Classic `[TOOL_CALLS] [...]` JSON format.
  const marker = /\[TOOL_CALLS\]\s*/i;
  const match = marker.exec(withoutThink);
  if (match) {
    let jsonStart = match.index + match[0].length;
    while (jsonStart < withoutThink.length && /\s/.test(withoutThink[jsonStart])) jsonStart++;
    const balanced = extractBalancedJson(withoutThink, jsonStart);
    if (balanced) {
      try {
        const parsed = JSON.parse(balanced.slice);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const calls: ParsedToolCall[] = [];
        for (const item of list) {
          const tc = toToolCallFromObject(item, calls.length + 1, allowedToolNames);
          if (tc) calls.push(tc);
        }
        if (calls.length > 0) {
          const before = withoutThink.slice(0, match.index).trim();
          const after = withoutThink.slice(balanced.endIdx + 1).trim();
          return { toolCalls: calls, cleanedText: [before, after].filter(Boolean).join(" ").trim() };
        }
      } catch {
        /* fall through */
      }
    }
  }

  // 4. Generic fenced JSON or standalone JSON object matching known MCP tool names.
  if (allowedToolNames && allowedToolNames.size > 0) {
    const calls: ParsedToolCall[] = [];
    const fenceRe = /```(?:json|tool_call)?\s*([\s\S]*?)```/gi;
    const cleaned = withoutThink.replace(fenceRe, (full, inner: string) => {
      const trimmed = inner.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return full;
      try {
        const parsed = JSON.parse(trimmed);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        let added = 0;
        for (const item of list) {
          const tc = toToolCallFromObject(item, calls.length + 1, allowedToolNames);
          if (tc) {
            calls.push(tc);
            added++;
          }
        }
        return added > 0 ? "" : full;
      } catch {
        return full;
      }
    });
    if (calls.length > 0) {
      return { toolCalls: calls, cleanedText: cleaned.replace(/\s+/g, " ").trim() };
    }

    const trimmedAll = withoutThink.trim();
    if (trimmedAll.startsWith("{") || trimmedAll.startsWith("[")) {
      const bal = extractBalancedJson(trimmedAll, 0);
      if (bal) {
        try {
          const parsed = JSON.parse(bal.slice);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of list) {
            const tc = toToolCallFromObject(item, calls.length + 1, allowedToolNames);
            if (tc) calls.push(tc);
          }
          if (calls.length > 0) {
            const rest = trimmedAll.slice(bal.endIdx + 1).trim();
            return { toolCalls: calls, cleanedText: rest };
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  return { toolCalls: [], cleanedText: content };
}

/**
 * Execute one OpenAI-compatible chat completion call against Ollama (or another
 * local OpenAI-compatible runtime) and normalize content, tool calls, stop
 * reason, and token usage across all open-source model families.
 */
export async function callLocalModel(o: LocalModelCallOptions): Promise<LocalModelCallResult> {
  const body: Record<string, unknown> = {
    model: o.model,
    messages: o.messages,
    temperature: o.temperature ?? DEFAULT_LOCAL_MODELS_TEMPERATURE,
    max_tokens: o.maxTokens ?? DEFAULT_LOCAL_MODELS_MAX_TOKENS,
  };

  if (o.reasoningEffort) {
    body.reasoning_effort = o.reasoningEffort;
  }
  if (typeof o.numCtx === "number" && Number.isFinite(o.numCtx) && o.numCtx > 0) {
    body.options = { num_ctx: Math.trunc(o.numCtx) };
  }

  if (!o.promptModeTools && o.toolChoice !== "none" && o.tools.length > 0) {
    body.tools = o.tools;
    body.tool_choice = "auto";
  }

  try {
    o.onThinking?.();
  } catch {
    /* UI hooks must never break a model call */
  }

  const data = await o.client.createChatCompletion(body, o.signal);
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
  const message = choice?.message ?? {};
  const rawContent = typeof message.content === "string" ? message.content : "";

  const structuredCalls: ParsedToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (let i = 0; i < message.tool_calls.length; i++) {
      const tc = message.tool_calls[i];
      const name = typeof tc?.function?.name === "string" ? tc.function.name.trim() : "";
      if (!name) continue;
      const id = typeof tc?.id === "string" && tc.id.trim() ? tc.id.trim() : `call_${i + 1}`;
      const parsedArgs = parseArguments(tc?.function?.arguments);
      structuredCalls.push({
        id,
        name,
        args: parsedArgs.args,
        rawArguments: parsedArgs.rawArguments,
        ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError } : {}),
      });
    }
  }

  let toolCalls = structuredCalls;
  let visibleContent = rawContent;

  if (toolCalls.length === 0 && o.toolChoice !== "none" && rawContent.trim()) {
    const allowed = new Set(o.tools.map((t) => t.function.name));
    const fallback = parseFallbackToolCalls(rawContent, allowed.size > 0 ? allowed : undefined);
    if (fallback.toolCalls.length > 0) {
      toolCalls = fallback.toolCalls;
      visibleContent = fallback.cleanedText;
    }
  }

  const text = stripThinkingTags(visibleContent);
  const openAiToolCalls: OpenAiToolCall[] | undefined =
    !o.promptModeTools && toolCalls.length > 0
      ? toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments,
          },
        }))
      : undefined;

  const assistantMessage: OpenAiMessage = o.promptModeTools
    ? {
        role: "assistant",
        content: rawContent || "",
      }
    : {
        role: "assistant",
        content: visibleContent || (openAiToolCalls ? null : ""),
        ...(openAiToolCalls ? { tool_calls: openAiToolCalls } : {}),
      };

  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
  const stopReason =
    toolCalls.length > 0
      ? "tool_calls"
      : finishReason === "length"
        ? "max_tokens"
        : finishReason || "stop";

  const rawUsage = data?.usage ?? {};
  const usage: TokenUsage = {
    inputTokens: toTokenCount(rawUsage.prompt_tokens),
    outputTokens: toTokenCount(rawUsage.completion_tokens),
    cacheReadTokens: toTokenCount(rawUsage.prompt_tokens_details?.cached_tokens),
  };

  return { assistantMessage, toolCalls, stopReason, text, usage };
}
