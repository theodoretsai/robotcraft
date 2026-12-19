import { useEffect, useRef, useState } from "react";
import { PROMPT_MAX_LEN } from "shared";
import { sendPrompt } from "../state/net.ts";
import { useStore } from "../state/store.ts";

/** Bottom-center prompt launcher / panel, sitting just above the hotbar. */
export function PromptBar() {
  const promptOpen = useStore((s) => s.promptOpen);

  if (!promptOpen) {
    return (
      <div className="prompt-wrap">
        <button
          type="button"
          className="panel prompt-pill"
          onClick={() => useStore.getState().setPromptOpen(true)}
        >
          <span aria-hidden="true">💬</span> Walk up to a robot and press E
          <span className="prompt-pill-key">(or click to message the selected robot)</span>
        </button>
      </div>
    );
  }

  return <PromptPanel />;
}

/**
 * If the message opens by addressing a robot by name ("Bolt, ...", "@Bolt ...",
 * "hey Bolt ...", "robot_2: ..."), return that robot's id. Only the leading
 * address counts, so mentioning a robot in the middle of a message never
 * overrides the dropdown selection.
 */
function addressedRobotId(text: string, robotIds: string[], robots: Record<string, { id: string; name: string }>): string | null {
  const m = text.trimStart().match(/^(?:(?:hey|hi|hello|ok|yo)[\s,]+)?@?([A-Za-z][A-Za-z0-9_]*)\b/i);
  if (!m) return null;
  const word = m[1].toLowerCase();
  const hit = robotIds.find((id) => id.toLowerCase() === word || (robots[id]?.name ?? "").toLowerCase() === word);
  return hit ?? null;
}

function PromptPanel() {
  const robots = useStore((s) => s.robots);
  const robotOrder = useStore((s) => s.robotOrder);
  const selectedRobotId = useStore((s) => s.selectedRobotId);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // Value must always match an <option>; fall back to the first robot.
  const robotId =
    selectedRobotId && robots[selectedRobotId] ? selectedRobotId : (robotOrder[0] ?? "");
  const addressedId = addressedRobotId(text, robotOrder, robots);
  const targetId = addressedId ?? robotId;
  const robot = robotId ? robots[robotId] : undefined;
  const targetRobot = targetId ? robots[targetId] : undefined;
  const byMention = addressedId !== null && addressedId !== robotId;
  const canSend = text.trim().length > 0 && targetId.length > 0;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Backup close: Escape works even if focus left the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        useStore.getState().setPromptOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = () => useStore.getState().setPromptOpen(false);

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || !targetId) return;
    if (targetId !== robotId) useStore.getState().selectRobot(targetId);
    sendPrompt(targetId, trimmed);
    setText("");
    close();
  };

  return (
    <div className="prompt-wrap" onPointerDown={(e) => e.stopPropagation()}>
      <form
        className="panel prompt-panel"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          // Keep typing (and select navigation) away from the 3D layer's game keys.
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
        onKeyUp={(e) => e.stopPropagation()}
      >
        <div className="prompt-row">
          <label className="prompt-robot">
            <span className="prompt-to">To</span>
            <span
              className="prompt-robot-dot"
              style={{ background: (targetRobot ?? robot)?.color ?? "#8a8f98" }}
              aria-hidden="true"
            />
            <select
              className="prompt-select"
              value={robotId}
              onChange={(e) => useStore.getState().selectRobot(e.target.value)}
              aria-label="Robot"
            >
              {robotOrder.length === 0 && <option value="">No robots</option>}
              {robotOrder.map((id) => (
                <option key={id} value={id}>
                  {robots[id]?.name ?? id}
                </option>
              ))}
            </select>
          </label>
          <input
            ref={inputRef}
            className="prompt-input"
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={PROMPT_MAX_LEN}
            placeholder={targetRobot ? `Message ${targetRobot.name}…` : "Write a prompt…"}
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="Prompt"
          />
          <button type="submit" className="prompt-send" disabled={!canSend}>
            Send
          </button>
        </div>
        {byMention && targetRobot && (
          <div className="prompt-note prompt-mention">
            Addressed to <b>{targetRobot.name}</b> (named at the start of your message) — it will be sent to{" "}
            {targetRobot.name}, not {robot?.name ?? "the selected robot"}.
          </div>
        )}
        {targetRobot?.busy && (
          <div className="prompt-note">{targetRobot.name} is busy — this prompt will be queued.</div>
        )}
      </form>
    </div>
  );
}
