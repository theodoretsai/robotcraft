import { useEffect, useState } from "react";
import { useStore } from "../state/store.ts";

const HINT_ITEMS = [
  "Click to play",
  "WASD move",
  "Space jump",
  "Shift sprint",
  "LMB break",
  "RMB place",
  "1–9 / wheel select block",
  "V camera",
  "E talk to robot in front",
];

const DIM_AFTER_MS = 5000;
const REJECT_TTL_MS = 2500;

function rejectText(r: { reason: string; action?: "place" | "break" }): string {
  if (r.action === "break") return `Can't break: ${r.reason}`;
  if (r.action === "place") return `Can't place: ${r.reason}`;
  return r.reason;
}

/** Top-left controls hint (fades after a few seconds) plus transient build-reject toast. */
export function HintStrip() {
  const lastReject = useStore((s) => s.lastReject);
  const [dimmed, setDimmed] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDimmed(true), DIM_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);

  // Re-render once when the most recent rejection expires, so the toast disappears.
  useEffect(() => {
    if (!lastReject) return;
    const elapsed = Date.now() - lastReject.ts;
    if (elapsed >= REJECT_TTL_MS) return;
    const timer = window.setTimeout(() => setTick((t) => t + 1), REJECT_TTL_MS - elapsed + 25);
    return () => window.clearTimeout(timer);
  }, [lastReject, tick]);

  const showReject = lastReject != null && Date.now() - lastReject.ts < REJECT_TTL_MS;

  return (
    <>
      <div className={`panel hint-strip${dimmed ? " dimmed" : ""}`}>
        {HINT_ITEMS.map((hint, i) => (
          <span className="hint-item" key={hint}>
            {i > 0 && <span className="hint-sep"> · </span>}
            {hint}
          </span>
        ))}
      </div>
      <div className="reject-toast-wrap">
        {showReject && lastReject && (
          <div className="reject-toast" role="alert" key={lastReject.ts}>
            {rejectText(lastReject)}
          </div>
        )}
      </div>
    </>
  );
}
