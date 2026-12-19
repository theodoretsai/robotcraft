import { useEffect, useRef, useState } from "react";
import { sendModelList, sendModelSet } from "../state/net.ts";
import { useStore } from "../state/store.ts";

function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / 1e9;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

function isSameModelName(a: string, b: string): boolean {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  return la === lb || la === `${lb}:latest` || `${la}:latest` === lb;
}

/**
 * Compact top-right model chip + popover for switching between any locally
 * installed Ollama model or pulling any open-source model from Ollama by name.
 */
export function ModelPicker() {
  const brainStatus = useStore((s) => s.brainStatus);
  const [open, setOpen] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onPointerLockChange = () => {
      if (document.pointerLockElement) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onMouseDown);
    document.addEventListener("pointerlockchange", onPointerLockChange);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("pointerlockchange", onPointerLockChange);
    };
  }, [open]);

  if (!brainStatus) return null;

  const isLocalModels = brainStatus.brain === "local-models";
  const pulling = brainStatus.pulling;

  const toggle = () => {
    if (!isLocalModels) return;
    const next = !open;
    setOpen(next);
    if (next) sendModelList();
  };

  const select = (modelName: string) => {
    const clean = modelName.trim();
    if (!clean) return;
    sendModelSet(clean);
    setCustomModel("");
  };

  const label = pulling
    ? `Pulling ${pulling.model}${pulling.percent !== undefined ? ` (${pulling.percent}%)` : "…"}`
    : brainStatus.brain === "fake"
      ? "demo brain"
      : brainStatus.model;

  return (
    <div
      ref={wrapRef}
      className="model-picker-wrap"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={`chip model-chip ${isLocalModels ? "clickable" : ""} ${!brainStatus.reachable && isLocalModels ? "offline" : ""}`}
        onClick={toggle}
        title={
          isLocalModels
            ? `Active local model: ${brainStatus.model} (${brainStatus.baseUrl ?? ""}) — click to switch or pull any model`
            : `Brain: ${brainStatus.brain} (${brainStatus.model})`
        }
      >
        <span aria-hidden="true">{pulling ? "⬇" : "🧠"}</span>
        <span className="model-chip-name">{label}</span>
        {isLocalModels && <span className="model-chip-caret">{open ? "▴" : "▾"}</span>}
      </button>

      {open && isLocalModels && (
        <div className="panel model-popover">
          <div className="model-popover-head">
            <span className="model-popover-title">Local Models</span>
            <div className="model-popover-actions">
              <button
                type="button"
                className="model-icon-btn"
                onClick={() => sendModelList()}
                title="Refresh local Ollama models"
              >
                ↻
              </button>
              <button
                type="button"
                className="model-icon-btn"
                onClick={() => setOpen(false)}
                title="Close"
              >
                ✕
              </button>
            </div>
          </div>

          {!brainStatus.reachable && (
            <div className="model-status-warn">
              Ollama unreachable at <code>{brainStatus.baseUrl}</code>. Start Ollama and click ↻.
            </div>
          )}

          {pulling && (
            <div className="model-pull-progress">
              <div>
                Pulling <b>{pulling.model}</b>: {pulling.status}
                {pulling.percent !== undefined ? ` (${pulling.percent}%)` : ""}
              </div>
              {pulling.percent !== undefined && (
                <div className="model-progress-track">
                  <div className="model-progress-fill" style={{ width: `${pulling.percent}%` }} />
                </div>
              )}
            </div>
          )}

          <div className="model-list scrollable">
            {brainStatus.models.length === 0 ? (
              <div className="model-empty">No local models found yet. Pull any model below.</div>
            ) : (
              brainStatus.models.map((m) => {
                const active = isSameModelName(m.name, brainStatus.model);
                const meta = [m.parameterSize, formatBytes(m.sizeBytes)].filter(Boolean).join(" · ");
                return (
                  <button
                    key={m.name}
                    type="button"
                    className={`model-item ${active ? "active" : ""}`}
                    disabled={Boolean(pulling)}
                    onClick={() => select(m.name)}
                  >
                    <span className="model-item-name">
                      {active ? "● " : ""}
                      {m.name}
                    </span>
                    {meta && <span className="model-item-meta">{meta}</span>}
                  </button>
                );
              })
            )}
          </div>

          <form
            className="model-pull-form"
            onSubmit={(e) => {
              e.preventDefault();
              select(customModel);
            }}
          >
            <input
              type="text"
              className="model-pull-input"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
              placeholder="Any Ollama model (e.g. qwen3:14b, llama3.2, gemma3)"
              disabled={Boolean(pulling)}
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="submit"
              className="model-pull-btn"
              disabled={!customModel.trim() || Boolean(pulling)}
            >
              Use / Pull
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
