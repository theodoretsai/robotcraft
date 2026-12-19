import { useEffect, useRef } from "react";
import { GameView } from "./game/GameView.ts";
import { connect } from "./state/net.ts";
import { useStore } from "./state/store.ts";
import { ChatLog } from "./ui/ChatLog.tsx";
import { Crosshair } from "./ui/Crosshair.tsx";
import { HintStrip } from "./ui/HintStrip.tsx";
import { Hotbar } from "./ui/Hotbar.tsx";
import { PromptBar } from "./ui/PromptBar.tsx";
import { QueueBar } from "./ui/QueueBar.tsx";
import { RobotInspector } from "./ui/RobotInspector.tsx";

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const showHud = new URLSearchParams(window.location.search).get("hud") !== "0";

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const view = new GameView(container, {
      onSelectRobot: (id) => useStore.getState().selectRobot(id),
      onRequestPrompt: (robotId) => {
        // E pressed with a robot in front: talk to THAT robot.
        const s = useStore.getState();
        s.selectRobot(robotId);
        s.setPromptOpen(true);
      },
    });
    connect();
    return () => {
      view.dispose();
    };
  }, []);

  return (
    <>
      <div ref={containerRef} className="game-container" />
      {showHud && (
        <div className="hud">
          <QueueBar />
          <HintStrip />
          <RobotInspector />
          <ChatLog />
          <Crosshair />
          <PromptBar />
          <Hotbar />
        </div>
      )}
    </>
  );
}
