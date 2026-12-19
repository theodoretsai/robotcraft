/**
 * Thin wrapper around the Anthropic SDK for one streamed model call:
 * streaming request -> finalMessage() -> normalized content/stop reason/text/usage.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { TokenUsage } from "../contracts.ts";

/** Default client: picks up ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / `ant auth login` profile. */
export function createAnthropicClient(): Anthropic {
  return new Anthropic();
}

export interface ClaudeCallOptions {
  client: any;
  model: string;
  effort: string;
  system: string;
  tools: any[];
  messages: any[];
  toolChoice?: "auto" | "none";
  maxTokens?: number;
  onThinking?: () => void;
}

export interface ClaudeCallResult {
  content: any[];
  stopReason: string;
  text: string;
  /** Extracted adaptive-thinking text (if any thinking blocks were returned). */
  thinking?: string;
  usage: TokenUsage;
}

function toTokenCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * One streamed Claude call.
 *
 * - Adaptive thinking, effort via output_config, static system block with an
 *   ephemeral cache breakpoint (tools carry the other breakpoint).
 * - Server-side refusal fallbacks: beta `server-side-fallback-2026-07-01` with
 *   `fallbacks: "default"`; a final refusal still surfaces as stopReason "refusal".
 * - Only relies on `stream.finalMessage()` (plus an optional `.on` listener) so
 *   test doubles stay trivial.
 */
export async function callClaude(o: ClaudeCallOptions): Promise<ClaudeCallResult> {
  const params = {
    model: o.model,
    max_tokens: o.maxTokens ?? 2048,
    thinking: { type: "adaptive" },
    output_config: { effort: o.effort },
    system: [{ type: "text", text: o.system, cache_control: { type: "ephemeral" } }],
    tools: o.tools,
    messages: o.messages,
    tool_choice: { type: o.toolChoice ?? "auto" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  } as any;

  const stream = o.client.beta.messages.stream(params);

  // Signal "thinking" once the request is underway. We notify immediately rather
  // than waiting for the first stream event so the indicator appears as soon as
  // the call starts (and works identically with simple test doubles).
  try {
    o.onThinking?.();
  } catch {
    /* UI hooks must never break a model call */
  }

  const msg: any = await stream.finalMessage();

  const content: any[] = Array.isArray(msg?.content) ? msg.content : [];
  const text = content
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string)
    .join("");
  const thinkingParts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
      thinkingParts.push(b.thinking.trim());
    } else if (b.type === "redacted_thinking") {
      thinkingParts.push("[redacted thinking]");
    }
  }
  const thinking = thinkingParts.join("\n\n");

  const rawUsage = msg?.usage ?? {};
  const usage: TokenUsage = {
    inputTokens: toTokenCount(rawUsage.input_tokens),
    outputTokens: toTokenCount(rawUsage.output_tokens),
    cacheReadTokens: toTokenCount(rawUsage.cache_read_input_tokens),
  };

  const stopReason = typeof msg?.stop_reason === "string" && msg.stop_reason ? msg.stop_reason : "end_turn";

  return { content, stopReason, text, ...(thinking ? { thinking } : {}), usage };
}
