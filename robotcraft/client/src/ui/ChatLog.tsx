import { useEffect, useMemo, useRef } from "react";
import { PLAYER_COLOR } from "shared";
import { useStore, type ChatEntry } from "../state/store.ts";

const ROBOT_FALLBACK_COLOR = "#ffd27f";
const SYSTEM_COLOR = "#9aa3ad";

/** Bottom-left chat log: player prompts, robot `say` messages, final replies, system notes. */
export function ChatLog() {
  const chat = useStore((s) => s.chat);
  const robots = useStore((s) => s.robots);
  const scrollRef = useRef<HTMLDivElement>(null);

  const robotColors = useMemo(() => {
    const map: Record<string, string> = {};
    for (const r of Object.values(robots)) {
      map[r.name] = r.color;
      map[r.id] = r.color;
    }
    return map;
  }, [robots]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat]);

  const nameColor = (entry: ChatEntry): string => {
    if (entry.kind === "player") return PLAYER_COLOR;
    if (entry.kind === "system") return SYSTEM_COLOR;
    return robotColors[entry.name] ?? ROBOT_FALLBACK_COLOR;
  };

  return (
    <div className="panel chat-log">
      <div className="chat-head">
        <span className="chat-head-dot" aria-hidden="true" />
        Chat
      </div>
      <div className="chat-scroll scrollable" ref={scrollRef}>
        {chat.length === 0 ? (
          <div className="chat-empty">Robot chat and replies appear here.</div>
        ) : (
          chat.map((entry) => (
            <div key={entry.id} className={`chat-entry chat-${entry.kind}`}>
              {entry.name && (
                <>
                  <span className="chat-name" style={{ color: nameColor(entry) }}>
                    {entry.name}
                  </span>
                  {entry.to && (
                    <>
                      <span className="chat-arrow"> → </span>
                      <span
                        className="chat-name"
                        style={{ color: robotColors[entry.to] ?? ROBOT_FALLBACK_COLOR }}
                      >
                        {entry.to}
                      </span>
                    </>
                  )}
                  {": "}
                </>
              )}
              <span className="chat-text">{entry.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
