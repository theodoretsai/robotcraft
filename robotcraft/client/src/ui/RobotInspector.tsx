import { useEffect, useMemo, useRef } from "react";
import { toolTier, toolTierLabel } from "shared";
import { useStore } from "../state/store.ts";

function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…` : clean;
}

/** Compact one-line rendering of MCP tool arguments for the activity feed. */
function fmtArgs(tool: string, args: Record<string, unknown>): string {
  const x = args.x;
  const y = args.y;
  const z = args.z;
  switch (tool) {
    case "mine":
      if (typeof x === "number" && typeof y === "number" && typeof z === "number") {
        return `(${x},${y},${z})`;
      }
      break;
    case "place": {
      const block = typeof args.block === "string" ? ` ${args.block}` : "";
      if (typeof x === "number" && typeof y === "number" && typeof z === "number") {
        return `(${x},${y},${z})${block}`;
      }
      break;
    }
    case "move_to":
      if (typeof x === "number" && typeof z === "number") return `(${x},${z})`;
      break;
    case "craft": {
      const recipe = typeof args.recipe === "string" ? args.recipe : "?";
      const count = typeof args.count === "number" ? ` ×${args.count}` : "";
      return `${recipe}${count}`;
    }
    case "say":
      return typeof args.text === "string" ? `"${truncate(args.text, 46)}"` : "";
    case "observe":
      return typeof args.radius === "number" ? `r${args.radius}` : "";
    case "inventory":
      return "";
    default:
      break;
  }
  if (Object.keys(args).length === 0) return "";
  try {
    return truncate(JSON.stringify(args) ?? "", 60);
  } catch {
    return "";
  }
}

/** Left-side inspector for the currently selected robot. */
export function RobotInspector() {
  const robot = useStore((s) => (s.selectedRobotId ? s.robots[s.selectedRobotId] : undefined));
  const robots = useStore((s) => s.robots);
  const steps = useStore((s) => s.steps);
  const robotId = robot?.id;

  // `steps` holds the latest turn's steps from every robot that acted in it
  // (including teammates helping via ask_robot). Show the whole team's live
  // feed — newest at the bottom — so delegation is visible as it happens.
  const robotSteps = useMemo(() => steps.slice(-14), [steps]);
  const teamTurn = useMemo(() => {
    const ids = new Set(steps.map((st) => st.robotId));
    if (ids.size > 1) return true;
    return robotId != null && ids.size === 1 && !ids.has(robotId);
  }, [steps, robotId]);

  const items = useMemo(() => {
    const inv = robot?.inventory;
    if (!inv) return [];
    return Object.entries(inv)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [robot?.inventory]);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [robotSteps]);

  if (!robot) {
    return (
      <div className="panel inspector scrollable">
        <div className="inspector-empty">Click a robot to inspect it.</div>
      </div>
    );
  }

  return (
    <div className="panel inspector scrollable">
      <div className="inspector-head">
        <div className="inspector-title-row">
          <span className="robot-dot" style={{ background: robot.color }} aria-hidden="true" />
          <span className="inspector-name">{robot.name}</span>
          <span className="inspector-id">{robot.id}</span>
        </div>
        {robot.busy ? (
          <div className="inspector-status busy">
            <span
              className="pulse-dot"
              style={{ background: robot.color }}
              aria-hidden="true"
            />
            <span className="status-text" title={robot.activity ?? undefined}>
              {robot.thinking
                ? "thinking…"
                : robot.activity
                  ? `working: ${robot.activity}`
                  : "working…"}
            </span>
          </div>
        ) : (
          <div className="inspector-status">
            <span className="idle-dot" aria-hidden="true" />
            <span>idle</span>
          </div>
        )}
      </div>

      <div className="inspector-section">
        <div className="section-label">Stats</div>
        <div className="kv">
          <span className="kv-k">POS</span>
          <span className="kv-v">
            ({robot.x}, {robot.y}, {robot.z})
          </span>
        </div>
        <div className="kv">
          <span className="kv-k">FACING</span>
          <span className="kv-v">{robot.facing}</span>
        </div>
      </div>

      <div className="inspector-section">
        <div className="section-label">Tools</div>
        <div className="kv">
          <span className="kv-k">TIER</span>
          <span className="kv-v">{toolTierLabel(toolTier(robot.inventory))}</span>
        </div>
      </div>

      <div className="inspector-section">
        <div className="section-label">Inventory</div>
        {items.length === 0 ? (
          <div className="muted-empty">(empty)</div>
        ) : (
          <div className="chips">
            {items.map(([item, count]) => (
              <span className="chip-item" key={item}>
                {item} <span className="chip-count">×{count}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="inspector-section">
        <div className="section-label">{teamTurn ? "Team activity (this turn)" : "Activity"}</div>
        {robotSteps.length === 0 ? (
          <div className="muted-empty">(no actions yet)</div>
        ) : (
          <div className="activity-list scrollable" ref={listRef}>
            {robotSteps.map((st) => {
              const args = fmtArgs(st.tool, st.args);
              const summary = st.summary.replace(/\s+/g, " ").trim();
              const actor = robots[st.robotId];
              return (
                <div key={st.id} className={`step-row ${st.ok ? "ok" : "fail"}`}>
                  <span className="step-icon" aria-hidden="true">
                    {st.ok ? "✓" : "✗"}
                  </span>
                  <div className="step-body">
                    <div className="step-line">
                      {(teamTurn || st.robotId !== robotId) && (
                        <span
                          className="step-actor"
                          style={{ color: actor?.color ?? "#9aa3ad" }}
                        >
                          {actor?.name ?? st.robotId}
                        </span>
                      )}
                      <span className="step-tool">{st.tool}</span>
                      {args && <span className="step-args">{args}</span>}
                    </div>
                    {summary && (
                      <div className="step-summary" title={st.summary}>
                        {summary}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
