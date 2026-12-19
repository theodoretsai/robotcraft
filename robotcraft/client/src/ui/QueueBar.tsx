import { useMemo } from "react";
import { useStore } from "../state/store.ts";
import { ModelPicker } from "./ModelPicker.tsx";

function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…` : clean;
}

function phaseLabel(phase: "started" | "thinking" | "step"): string {
  return phase === "step" ? "acting" : "thinking…";
}

/** Top-right cluster: connection state, world revision, active turn and queue. */
export function QueueBar() {
  const connected = useStore((s) => s.connected);
  const snapshotSeq = useStore((s) => s.snapshotSeq);
  const rev = useStore((s) => s.rev);
  const activeTurn = useStore((s) => s.activeTurn);
  const queue = useStore((s) => s.queue);
  const robots = useStore((s) => s.robots);
  const turnCap = useStore((s) => s.turnCap);

  const connState = connected ? "ok" : snapshotSeq === 0 ? "pending" : "down";
  const connLabel = connected ? "Connected" : snapshotSeq === 0 ? "Connecting…" : "Reconnecting…";

  const queued = useMemo(
    () => queue.filter((q) => !activeTurn || q.turnId !== activeTurn.turnId),
    [queue, activeTurn],
  );

  const activeRobot = activeTurn ? robots[activeTurn.robotId] : undefined;

  return (
    <div className="queue-bar">
      <span className={`chip conn ${connState}`}>
        <span className="conn-dot" />
        {connLabel}
      </span>
      <span className="chip rev-chip">rev {rev}</span>
      <ModelPicker />

      {activeTurn && (
        <span
          className="chip turn-chip active"
          title={`${activeRobot?.name ?? activeTurn.robotId}: ${activeTurn.prompt}`}
        >
          <span className="chip-dot" style={{ background: activeRobot?.color ?? "#ffd27f" }} />
          <span className="turn-name">{activeRobot?.name ?? activeTurn.robotId}:</span>
          <span className="turn-prompt">{truncate(activeTurn.prompt, 40)}</span>
          <span className="turn-progress">
            {activeTurn.used}/{turnCap} actions
          </span>
          <span className={`turn-phase ${activeTurn.phase}`}>{phaseLabel(activeTurn.phase)}</span>
        </span>
      )}

      {queued.map((q) => {
        const robot = robots[q.robotId];
        const name = robot?.name ?? q.robotId;
        return (
          <span className="chip queue-chip" key={q.turnId} title={`${name}: ${q.prompt}`}>
            <span className="q-icon" aria-hidden="true">
              ⏳
            </span>
            <span className="q-name">{name}:</span>
            <span className="q-text">{truncate(q.prompt, 30)}</span>
          </span>
        );
      })}
    </div>
  );
}
