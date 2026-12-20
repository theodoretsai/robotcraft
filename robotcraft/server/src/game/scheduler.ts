/**
 * Turn scheduler: FIFO robot turn queue with a single world lock (one robot turn
 * at a time). Owns the turn lifecycle: queue broadcasts, live step/delta events,
 * event + turn persistence, periodic world saves, and token/action logging.
 */
import { OBSERVE_DEFAULT_RADIUS, PLAYER_NAME, PROMPT_MAX_LEN } from "shared";
import type { QueuedTurn, ServerMessage } from "shared";
import { asTraceBus } from "../agent/tracer.ts";
import type { TraceBus } from "../agent/tracer.ts";
import type {
  Config,
  EventRow,
  IWorldSim,
  RunTurnFn,
  SchedulerDeps,
  StepEvent,
  TokenUsage,
  TurnOutcome,
  TurnRow,
} from "../contracts.ts";
import type { Store } from "../db/store.ts";

/** SchedulerDeps with the store refined to the concrete Store class. */
export type SchedulerOptions = Omit<SchedulerDeps, "store"> & { store: Store };

const BILLING_PAUSED_MESSAGE =
  "Robot turns are paused: the Claude API account is out of credit (402 Insufficient Balance). Top up the API account or set ANTHROPIC_API_KEY and restart the server. You can still walk around and build.";

export type EnqueueResult =
  | { ok: true; item: QueuedTurn }
  | { ok: false; error: string };

interface ActiveTurn {
  turnId: string;
  robotId: string;
  prompt: string;
}

const MAX_RECENT_EVENTS = 6;

function zeroUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
}

/** ISO timestamp of local midnight today (turns store UTC ISO strings, so lexicographic compare works). */
function startOfTodayIso(now: Date = new Date()): string {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  return midnight.toISOString();
}

function oneLine(text: string, max = 200): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
}

export class Scheduler {
  private readonly world: IWorldSim;
  private readonly store: Store;
  private readonly send: (msg: ServerMessage) => void;
  private readonly runTurn: RunTurnFn;
  private readonly config: Config;
  private readonly tracer: TraceBus | null;

  private readonly queue: QueuedTurn[] = [];
  private active: ActiveTurn | null = null;
  private activeAbort: AbortController | null = null;
  private billingPaused = false;
  private inflight: Promise<void> | null = null;
  private stopped = false;
  private counter = 0;
  private turnNumber = 1;
  private recentEvents: string[] = [];

  constructor(deps: SchedulerOptions) {
    this.world = deps.world;
    this.store = deps.store;
    this.send = deps.send;
    this.runTurn = deps.runTurn;
    this.config = deps.config;
    this.tracer = asTraceBus(deps.tracer);
  }

  /** Validate and enqueue a prompt for a robot. Starts pumping when idle. */
  enqueue(robotId: string, prompt: string, by: string): EnqueueResult {
    if (typeof robotId !== "string" || !robotId) {
      return { ok: false, error: "Unknown robot." };
    }
    const robot = this.world.getRobot(robotId);
    if (!robot) {
      return { ok: false, error: `Unknown robot "${robotId}".` };
    }
    if (this.billingPaused) {
      return { ok: false, error: BILLING_PAUSED_MESSAGE };
    }

    const text = typeof prompt === "string" ? prompt.trim() : "";
    if (!text) {
      return { ok: false, error: "Prompt is empty." };
    }
    if (text.length > PROMPT_MAX_LEN) {
      return { ok: false, error: `Prompt is too long (max ${PROMPT_MAX_LEN} characters).` };
    }

    let countToday: number;
    try {
      countToday = this.store.countTurnsSince(startOfTodayIso());
    } catch (err) {
      console.error("[scheduler] failed to count today's turns:", err);
      return { ok: false, error: "Could not check the daily turn limit; try again." };
    }
    if (countToday >= this.config.dailyTurnCap) {
      return {
        ok: false,
        error: `Daily turn limit reached (${this.config.dailyTurnCap} turns). Try again tomorrow.`,
      };
    }

    const turnId = `turn_${Date.now().toString(36)}_${this.counter++}`;
    const item: QueuedTurn = { turnId, robotId, prompt: text, by: typeof by === "string" && by ? by : "player" };
    this.queue.push(item);

    this.emit({ type: "queue", items: this.getQueue() });
    this.emit({
      type: "chat",
      from: { kind: "player", id: "player", name: PLAYER_NAME },
      text,
      turnId,
      to: robot.name,
    });

    this.pump();
    return { ok: true, item };
  }

  getQueue(): QueuedTurn[] {
    return this.queue.map((q) => ({ ...q }));
  }

  getActive(): { turnId: string; robotId: string; prompt: string } | null {
    return this.active ? { ...this.active } : null;
  }

  start(): void {
    this.stopped = false;
    this.pump();
  }

  /** Abort the current turn (checked between LLM calls) and wait for it to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    try {
      this.activeAbort?.abort();
    } catch {
      /* ignore */
    }
    const inflight = this.inflight;
    if (inflight) {
      try {
        await inflight;
      } catch (err) {
        console.error("[scheduler] in-flight turn rejected during stop:", err);
      }
    }
  }

  /** Record a short human-readable event for the next turn's RECENT EVENTS (last 6 kept). */
  noteEvent(summary: string): void {
    const line = oneLine(summary);
    if (!line) return;
    this.recentEvents.push(line);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }

  private emit(msg: ServerMessage): void {
    try {
      this.send(msg);
    } catch (err) {
      console.error("[scheduler] send failed:", err);
    }
  }

  /** Start the next queued turn if idle. */
  pump(): void {
    if (this.stopped) return;
    if (this.active || this.inflight) return;
    if (this.queue.length === 0) return;

    const item = this.queue.shift()!;
    const robot = this.world.getRobot(item.robotId);
    const robotName = robot?.name ?? item.robotId;
    const { turnId, robotId } = item;
    const prompt = item.prompt;

    this.active = { turnId, robotId, prompt };
    this.emit({ type: "queue", items: this.getQueue() });
    this.emit({ type: "turn", phase: "started", turnId, robotId, prompt });

    if (this.tracer) {
      let initialObservation = "";
      try {
        initialObservation = this.world.observeText(robotId, OBSERVE_DEFAULT_RADIUS);
      } catch {
        initialObservation = "";
      }
      this.tracer.emit(turnId, "turn_start", {
        robotId,
        robotName,
        robotColor: robot?.color ?? "#ff8c42",
        prompt,
        brain: this.config.brain,
        model: this.config.brain === "fake" ? "scripted-demo" : this.config.model,
        budget: this.config.actionsPerTurn,
        turnNumber: this.turnNumber,
        observation: initialObservation,
      });
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    const startedAt = new Date();
    const startedAtIso = startedAt.toISOString();
    const turnNumber = this.turnNumber;
    const events: EventRow[] = [];

    const onThinking = () => {
      this.emit({ type: "turn", phase: "thinking", turnId, robotId });
    };

    const onStep = (step: StepEvent) => {
      try {
        // Steps of nested ask_robot turns carry the teammate's robotId.
        const stepRobotId = step.robotId ?? robotId;
        const stepRobot = this.world.getRobot(stepRobotId);
        const stepRobotName = stepRobot?.name ?? stepRobotId;
        const deltas = this.world.drainDeltas();
        if (deltas.length > 0) {
          this.emit({ type: "delta", rev: this.world.rev, changes: deltas });
        }
        if (this.tracer) {
          this.tracer.emit(turnId, "atomic_step", {
            robotId: stepRobotId,
            robotName: stepRobotName,
            robotColor: stepRobot?.color ?? "#ff8c42",
            tool: step.tool,
            args: step.args,
            ok: step.ok,
            cost: step.cost,
            summary: step.summary,
            ...(step.chat !== undefined ? { chat: step.chat } : {}),
            ...(step.chatTo !== undefined ? { chatTo: step.chatTo } : {}),
            ...(step.chatLines && step.chatLines.length > 0
              ? {
                  chatLines: step.chatLines.map((l) => {
                    const lr = this.world.getRobot(l.robotId);
                    return {
                      robotId: l.robotId,
                      robotName: lr?.name ?? l.robotId,
                      robotColor: lr?.color ?? "#ff8c42",
                      text: l.text,
                      ...(l.to ? { to: l.to } : {}),
                    };
                  }),
                }
              : {}),
          });
        }
        this.emit({
          type: "turn",
          phase: "step",
          turnId,
          robotId: stepRobotId,
          tool: step.tool,
          args: step.args,
          ok: step.ok,
          cost: step.cost,
          summary: step.summary,
        });
        if (step.chat) {
          this.emit({
            type: "chat",
            from: { kind: "robot", id: stepRobotId, name: stepRobotName },
            text: step.chat,
            turnId,
            ...(step.chatTo ? { to: step.chatTo } : {}),
          });
        }
        for (const line of step.chatLines ?? []) {
          const fromName = this.world.getRobot(line.robotId)?.name ?? line.robotId;
          this.emit({
            type: "chat",
            from: { kind: "robot", id: line.robotId, name: fromName },
            text: line.text,
            turnId,
            ...(line.to ? { to: line.to } : {}),
          });
        }
        events.push({
          turnId,
          seq: events.length + 1,
          actor: stepRobotId,
          kind: step.tool,
          payload: JSON.stringify({
            args: step.args,
            ok: step.ok,
            cost: step.cost,
            summary: step.summary,
          }),
        });
        if (step.cost > 0 || step.ok) {
          this.noteEvent(`robot ${stepRobotName}: ${step.summary}`);
        }
      } catch (err) {
        console.error(`[scheduler] onStep handler failed (${turnId}):`, err);
      }
    };

    const run = async (): Promise<void> => {
      let outcome: TurnOutcome;
      try {
        outcome = await this.runTurn({
          world: this.world,
          robotId,
          prompt,
          turnId,
          budget: this.config.actionsPerTurn,
          brain: this.config.brain,
          recentEvents: [...this.recentEvents],
          turnNumber,
          config: this.config,
          tracer: this.tracer ?? undefined,
          rootTurnId: turnId,
          signal: abort.signal,
          onThinking,
          onStep,
        });
      } catch (err) {
        // runTurn should never throw; treat a crash as a failed turn and release the lock.
        console.error(`[turn] ${turnId} runner threw:`, err);
        outcome = {
          reply: "Something went wrong during my turn.",
          actionsUsed: 0,
          usage: zeroUsage(),
          error: "turn_crashed",
        };
      }

      try {
        const reply =
          typeof outcome?.reply === "string" && outcome.reply.trim() ? outcome.reply.trim() : "Done.";
        const actionsUsed =
          typeof outcome?.actionsUsed === "number" && Number.isFinite(outcome.actionsUsed)
            ? outcome.actionsUsed
            : 0;
        const usage: TokenUsage = {
          inputTokens: Number.isFinite(outcome?.usage?.inputTokens) ? outcome.usage.inputTokens : 0,
          outputTokens: Number.isFinite(outcome?.usage?.outputTokens) ? outcome.usage.outputTokens : 0,
          cacheReadTokens: Number.isFinite(outcome?.usage?.cacheReadTokens) ? outcome.usage.cacheReadTokens : 0,
        };
        const error = typeof outcome?.error === "string" && outcome.error ? outcome.error : null;
        const endedAt = new Date();
        const ms = Math.max(0, endedAt.getTime() - startedAt.getTime());

        if (this.tracer) {
          this.tracer.emit(turnId, "turn_end", {
            reply,
            actionsUsed,
            usage,
            durationMs: ms,
            ...(error ? { error } : {}),
          });
        }

        // Persistence: a DB error must never wedge the scheduler.
        try {
          const row: TurnRow = {
            id: turnId,
            robotId,
            prompt,
            reply,
            actionsUsed,
            error,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            startedAt: startedAtIso,
            endedAt: endedAt.toISOString(),
          };
          this.store.insertTurn(row);
        } catch (err) {
          console.error(`[scheduler] failed to persist turn row ${turnId}:`, err);
        }
        try {
          if (events.length > 0) this.store.insertEvents(events);
        } catch (err) {
          console.error(`[scheduler] failed to persist events for ${turnId}:`, err);
        }
        try {
          this.store.saveWorld(this.world.serialize());
        } catch (err) {
          console.error(`[scheduler] failed to save world after ${turnId}:`, err);
        }

        const endedMsg: ServerMessage = error
          ? { type: "turn", phase: "ended", turnId, robotId, reply, actionsUsed, error }
          : { type: "turn", phase: "ended", turnId, robotId, reply, actionsUsed };
        this.emit(endedMsg);
        this.emit({
          type: "chat",
          from: { kind: "robot", id: robotId, name: robotName },
          text: reply,
          turnId,
        });
        if (error === "billing_error" || error === "api_error_402") {
          if (!this.billingPaused) {
            this.billingPaused = true;
            this.emit({
              type: "chat",
              from: { kind: "system", id: "system", name: "System" },
              text: BILLING_PAUSED_MESSAGE,
              turnId,
            });
          }
        }

        console.log(
          `[turn] robot=${robotId} actions=${actionsUsed} error=${error ?? "none"} in=${usage.inputTokens} out=${usage.outputTokens} cacheRead=${usage.cacheReadTokens} ms=${ms}`,
        );
      } catch (err) {
        console.error(`[scheduler] failed to settle turn ${turnId}:`, err);
      } finally {
        this.active = null;
        this.activeAbort = null;
        this.inflight = null;
        this.turnNumber++;
        this.pump();
      }
    };

    this.inflight = run();
  }
}
