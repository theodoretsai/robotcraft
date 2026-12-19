import { useStore } from "../state/store.ts";

/** Centered aiming "+" — visible while connected and not typing a prompt. */
export function Crosshair() {
  const connected = useStore((s) => s.connected);
  const promptOpen = useStore((s) => s.promptOpen);

  if (!connected || promptOpen) return null;

  return (
    <div className="crosshair" aria-hidden="true">
      <span className="crosshair-bar crosshair-h" />
      <span className="crosshair-bar crosshair-v" />
    </div>
  );
}
