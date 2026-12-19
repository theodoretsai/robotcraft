/**
 * Internal contract between server modules (owned by different files/agents).
 * Everything here is type-only so both sides can import it freely.
 */
import type { Delta, PlayerInfo, RobotInfo, SaveData, ServerMessage, ToolResult } from "shared";

export type ActorRef = { kind: "robot"; id: string } | { kind: "player"; id: "player" };

export type WorldAction =
  | { type: "move_to"; x: number; z: number }
  | { type: "mine"; x: number; y: number; z: number }
  | { type: "place"; x: number; y: number; z: number; block: string }
  | { type: "craft"; recipe: string; count: number }
  | { type: "say"; text: string };

export interface SimEvent {
  kind: string;
  payload: Record<string, unknown>;
}

export interface ApplyResult {
  result: ToolResult;
  deltas: Delta[];
  /** Non-null on success: kind is the action type ("move_to" | "mine" | "place" | "craft" | "say"). */
  event: SimEvent | null;
}

export interface PlayerStateReport {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

/** Implemented by server/src/world/world.ts (WorldSim). */
export interface IWorldSim {
  readonly rev: number;
  readonly size: { x: number; y: number; z: number };
  getBlock(x: number, y: number, z: number): number;
  getRobot(id: string): RobotInfo | undefined;
  getRobots(): RobotInfo[];
  getPlayer(): PlayerInfo;
  /** True if column (x,z) is blocked for robot pathing (occupied by another robot or the player). */
  apply(actor: ActorRef, action: WorldAction): ApplyResult;
  /** Human-readable observation text for robot (what the `observe` tool returns). */
  observeText(robotId: string, radius: number): string;
  /** Returns and clears deltas produced by apply() since the last drain. */
  drainDeltas(): Delta[];
  /** Validate + accept a player_state report. Returns false if rejected (out of bounds, inside block, too fast). */
  updatePlayerState(s: PlayerStateReport): boolean;
  serialize(): SaveData;
}

// ---------- MCP ----------

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpSession {
  listTools(): Promise<McpToolInfo[]>;
  /** Returns the text content of the tool result. */
  callTool(name: string, args: Record<string, unknown>): Promise<{ text: string }>;
  close(): Promise<void>;
}

// ---------- Runner ----------

export interface ChatLine {
  robotId: string;
  /** Name of the robot this line is addressed to (omitted for broadcast `say`). */
  to?: string;
  text: string;
}

export interface StepEvent {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  cost: number;
  summary: string;
  /** Set when the tool was a successful `say` call. */
  chat?: string;
  /** Robot this step belongs to (defaults to the turn's robot; set for nested `ask_robot` steps). */
  robotId?: string;
  /** Robot name a `say`/chat line is addressed to. */
  chatTo?: string;
  /** Extra robot-to-robot chat lines emitted by this step (e.g. ask_robot question and reply). */
  chatLines?: ChatLine[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface TurnOutcome {
  reply: string;
  actionsUsed: number;
  usage: TokenUsage;
  error?: string;
}

export type BrainKind = "local-models" | "claude" | "fake";

export interface LocalModelsConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
  timeoutMs?: number;
  numCtx?: number;
  reasoningEffort?: "low" | "medium" | "high" | "max";
}

export interface RunTurnOptions {
  world: IWorldSim;
  robotId: string;
  prompt: string;
  turnId: string;
  budget: number;
  brain: BrainKind;
  recentEvents: string[];
  turnNumber: number;
  config: Config;
  onThinking?: () => void;
  onStep?: (step: StepEvent) => void;
  signal?: AbortSignal;
  /** Multiplier for the pause inserted after each action so robots act at a watchable pace (0 disables; default 1). */
  paceScale?: number;
  /** Test seam: inject a fake Anthropic client for runClaudeTurn. */
  claudeClient?: unknown;
  /** Test seam: inject a fake OpenAI-compatible client for runLocalModelTurn. */
  localModelsClient?: unknown;
  /** Test seam: inject an MCP session instead of opening the in-process one. */
  mcp?: McpSession;
  /** Test seam: factory for MCP sessions (used for nested ask_robot sessions). */
  mcpFactory?: (robotId: string) => Promise<McpSession>;
  /** Nesting depth for ask_robot (0 = a robot acting on a player prompt; 1 = helping a teammate). */
  depth?: number;
}

export type RunTurnFn = (opts: RunTurnOptions) => Promise<TurnOutcome>;

// ---------- Config / DB / Scheduler ----------

export interface Config {
  port: number;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  actionsPerTurn: number;
  moveMaxSteps: number;
  maxRobots: number;
  dailyTurnCap: number;
  brain: BrainKind;
  dbPath: string;
  seed: number;
  saveIntervalMs: number;
  /** Local open-weight model server settings (used when brain === "local-models"). */
  localModels?: LocalModelsConfig;
  /** True when brain was forced to fake because no Claude credentials were found. */
  brainAutoFake?: boolean;
}

export interface TurnRow {
  id: string;
  robotId: string;
  prompt: string;
  reply: string;
  actionsUsed: number;
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  startedAt: string;
  endedAt: string;
}

export interface EventRow {
  turnId: string | null;
  seq: number;
  actor: string;
  kind: string;
  payload: string;
}

export interface SchedulerDeps {
  world: IWorldSim;
  store: unknown; // Store (db/store.ts) — typed structurally where used
  send: (msg: ServerMessage) => void;
  runTurn: RunTurnFn;
  config: Config;
}
