/**
 * RobotCraft server bootstrap: config -> SQLite store -> world -> scheduler ->
 * WebSocket gateway, live local-models controller, periodic saves, and graceful
 * shutdown.
 */
import { ROBOT_DEFS } from "shared";
import type { BrainStatus } from "shared";
import { checkLocalModelsHealth, findListedModelName, isModelListed, pullLocalModel } from "./agent/localModels.ts";
import { runTurn } from "./agent/runner.ts";
import { loadConfig } from "./config.ts";
import type { Config } from "./contracts.ts";
import { Store } from "./db/store.ts";
import { startGateway } from "./game/gateway.ts";
import { Scheduler } from "./game/scheduler.ts";
import { WorldSim } from "./world/world.ts";

const CLIENT_URL = "http://localhost:5173";
const SYSTEM_FROM = { kind: "system", id: "system", name: "System" } as const;
const NO_CREDENTIALS_WARNING =
  "No Anthropic credentials found — set ANTHROPIC_API_KEY or run `ant auth login` to enable the Claude brain. Running with the scripted demo brain (BRAIN=fake).";

function printBanner(
  config: Config,
  info: { loaded: boolean; seed: number; rev: number; size: { x: number; y: number; z: number }; robots: string },
): void {
  const lines: string[] = [
    "============================================================",
    "  RobotCraft server",
    "============================================================",
  ];
  if (config.brain === "fake") {
    if (config.brainAutoFake) lines.push(`  ${NO_CREDENTIALS_WARNING}`);
    else lines.push("  Brain:   fake (scripted demo brain, BRAIN=fake)");
  } else if (config.brain === "local-models") {
    const local = config.localModels;
    const endpoint = local?.baseUrl ?? "http://localhost:11434/v1";
    const temp = local?.temperature ?? 0.2;
    const effortPart = local?.reasoningEffort ? `, reasoning_effort=${local.reasoningEffort}` : "";
    lines.push(`  Brain:   local-models (model=${config.model}, temp=${temp}${effortPart})`);
    lines.push(`  LLM API: ${endpoint} (any Ollama/OpenAI-compatible model; compact skillset enabled)`);
  } else {
    lines.push(`  Brain:   claude (model=${config.model}, effort=${config.effort})`);
  }
  lines.push(
    `  World:   ${info.size.x}x${info.size.y}x${info.size.z}, seed ${info.seed}, rev ${info.rev}${info.loaded ? " (loaded from save)" : " (new)"}`,
  );
  lines.push(`  Robots:  ${info.robots || "(none)"}`);
  lines.push(`  DB:      ${config.dbPath}`);
  lines.push(`  Save:    every ${config.saveIntervalMs} ms`);
  lines.push(`  WS:      ws://localhost:${config.port}`);
  lines.push(`  Client:  ${CLIENT_URL}`);
  lines.push("============================================================");
  console.log(lines.join("\n"));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new Store(config.dbPath);

  const explicitModelEnv = Boolean(
    process.env.LOCAL_MODELS_MODEL?.trim() ||
      process.env.OLLAMA_MODEL?.trim() ||
      process.env.ROBOT_MODEL?.trim(),
  );

  let world: WorldSim;
  const saved = store.loadSave();
  if (saved) {
    world = WorldSim.fromSave(saved);
  } else {
    world = WorldSim.createNew(config.seed, ROBOT_DEFS.slice(0, config.maxRobots));
    try {
      store.saveWorld(world.serialize());
    } catch (err) {
      console.error("[boot] failed to write initial save:", err);
    }
  }

  let gw: ReturnType<typeof startGateway> | undefined;
  const localCfg = config.localModels;

  const brainState: BrainStatus = {
    brain: config.brain,
    model: config.model,
    ...(config.brain === "local-models" && localCfg ? { baseUrl: localCfg.baseUrl } : {}),
    reachable: config.brain !== "local-models",
    models: [],
    pulling: null,
  };

  const broadcastBrainStatus = (): void => {
    gw?.broadcast({
      type: "brain_status",
      status: {
        ...brainState,
        models: brainState.models.map((m) => ({ ...m })),
        pulling: brainState.pulling ? { ...brainState.pulling } : null,
      },
    });
  };

  const refreshModels = async (allowAutoPick = false): Promise<void> => {
    if (config.brain !== "local-models" || !localCfg) return;
    const health = await checkLocalModelsHealth({
      baseUrl: localCfg.baseUrl,
      model: localCfg.model,
      apiKey: localCfg.apiKey,
    });
    brainState.reachable = health.reachable;
    brainState.models = health.modelEntries;

    if (
      allowAutoPick &&
      !explicitModelEnv &&
      health.reachable &&
      health.modelAvailable === false &&
      health.modelEntries.length > 0
    ) {
      const picked = health.modelEntries[0].name;
      localCfg.model = picked;
      config.model = picked;
      brainState.model = picked;
      console.log(`[local-models] Default model not installed; auto-selected "${picked}".`);
    }

    broadcastBrainStatus();
  };

  let pullInFlight: Promise<void> | null = null;
  let pullAbort: AbortController | null = null;

  const selectModel = async (
    requestedModel: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (config.brain !== "local-models" || !localCfg) {
      return { ok: false, error: "Live model switching requires BRAIN=local-models." };
    }
    if (pullInFlight) {
      return {
        ok: false,
        error: `Already pulling ${brainState.pulling?.model ?? "a model"} — please wait for it to finish.`,
      };
    }

    await refreshModels(false);
    if (!brainState.reachable) {
      return {
        ok: false,
        error: `Local model server is not reachable at ${localCfg.baseUrl}. Start Ollama and try again.`,
      };
    }

    const listedNames = brainState.models.map((m) => m.name);
    const canonicalName = findListedModelName(requestedModel, listedNames);
    if (canonicalName) {
      localCfg.model = canonicalName;
      config.model = canonicalName;
      brainState.model = canonicalName;
      broadcastBrainStatus();
      gw?.broadcast({
        type: "chat",
        from: { ...SYSTEM_FROM },
        text: `Switched robot model to ${canonicalName}.`,
      });
      console.log(`[local-models] Switched active model to "${canonicalName}".`);
      return { ok: true };
    }

    brainState.pulling = { model: requestedModel, status: "starting pull…", percent: 0 };
    broadcastBrainStatus();
    gw?.broadcast({
      type: "chat",
      from: { ...SYSTEM_FROM },
      text: `Pulling "${requestedModel}" from Ollama…`,
    });

    const ac = new AbortController();
    pullAbort = ac;
    let lastBroadcastAt = 0;
    pullInFlight = (async () => {
      try {
        await pullLocalModel({
          baseUrl: localCfg.baseUrl,
          model: requestedModel,
          apiKey: localCfg.apiKey,
          signal: ac.signal,
          onProgress: (p) => {
            const now = Date.now();
            const statusChanged = brainState.pulling?.status !== p.status;
            brainState.pulling = {
              model: requestedModel,
              status: p.status,
              ...(p.percent !== undefined ? { percent: p.percent } : {}),
            };
            if (statusChanged || now - lastBroadcastAt >= 400) {
              lastBroadcastAt = now;
              broadcastBrainStatus();
            }
          },
        });
        await refreshModels(false);
        const resolved =
          findListedModelName(requestedModel, brainState.models.map((m) => m.name)) ?? requestedModel;
        localCfg.model = resolved;
        config.model = resolved;
        brainState.model = resolved;
        brainState.pulling = null;
        broadcastBrainStatus();
        gw?.broadcast({
          type: "chat",
          from: { ...SYSTEM_FROM },
          text: `Pulled and switched robot model to ${resolved}.`,
        });
        console.log(`[local-models] Pulled and activated "${resolved}".`);
      } catch (err) {
        brainState.pulling = null;
        broadcastBrainStatus();
        if (!ac.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          gw?.broadcast({
            type: "chat",
            from: { ...SYSTEM_FROM },
            text: `Failed to pull "${requestedModel}": ${msg}`,
          });
          console.error(`[local-models] Failed to pull "${requestedModel}":`, err);
        }
      } finally {
        pullInFlight = null;
        if (pullAbort === ac) pullAbort = null;
      }
    })();

    return { ok: true };
  };

  const scheduler = new Scheduler({
    world,
    store,
    send: (m) => gw?.broadcast(m),
    runTurn,
    config,
  });

  gw = startGateway({
    world,
    scheduler,
    config,
    getBrainStatus: () => ({
      ...brainState,
      models: brainState.models.map((m) => ({ ...m })),
      pulling: brainState.pulling ? { ...brainState.pulling } : null,
    }),
    onListModels: () => refreshModels(false),
    onSelectModel: selectModel,
    onPlayerEvent: (kind, payload) => {
      try {
        store.insertEvents([
          {
            turnId: null,
            seq: 0,
            actor: "player",
            kind,
            payload: JSON.stringify(payload),
          },
        ]);
      } catch (err) {
        console.error("[events] failed to record player event:", err);
      }
    },
  });

  scheduler.start();

  const saveTimer = setInterval(() => {
    try {
      store.saveWorld(world.serialize());
    } catch (err) {
      console.error("[save] periodic save failed:", err);
    }
  }, config.saveIntervalMs);
  saveTimer.unref();

  const info = world.serialize();
  printBanner(config, {
    loaded: saved !== null,
    seed: info.seed,
    rev: info.rev,
    size: info.size,
    robots: world
      .getRobots()
      .map((r: { id: string; name: string }) => `${r.id} (${r.name})`)
      .join(", "),
  });

  if (config.brain === "local-models" && localCfg) {
    void refreshModels(true).then(() => {
      if (!brainState.reachable) {
        console.warn(
          `[local-models] Local server not reachable at ${localCfg.baseUrl}. Start Ollama, vLLM, or llama-server before prompting robots (or use npm run dev:fake).`,
        );
      } else if (!isModelListed(localCfg.model, brainState.models.map((m) => m.name))) {
        const listed = brainState.models.slice(0, 6).map((m) => m.name).join(", ") || "(none)";
        console.warn(
          `[local-models] Connected to ${localCfg.baseUrl}, but "${localCfg.model}" is not installed (available: ${listed}). Pick or pull any Ollama model in the game HUD or set LOCAL_MODELS_MODEL.`,
        );
      } else {
        console.log(
          `[local-models] Ready at ${localCfg.baseUrl} — active model: ${localCfg.model} (${brainState.models.length} local model${brainState.models.length === 1 ? "" : "s"} available).`,
        );
      }
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[shutdown] ${signal} received — stopping turn, saving world, exiting.`);
    clearInterval(saveTimer);
    try {
      pullAbort?.abort();
    } catch {
      /* ignore */
    }
    try {
      await scheduler.stop();
    } catch (err) {
      console.error("[shutdown] scheduler.stop failed:", err);
    }
    try {
      await gw?.close();
    } catch (err) {
      console.error("[shutdown] gateway.close failed:", err);
    }
    try {
      store.saveWorld(world.serialize());
    } catch (err) {
      console.error("[shutdown] final save failed:", err);
    }
    try {
      store.close();
    } catch (err) {
      console.error("[shutdown] store.close failed:", err);
    }
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err) => {
  console.error("[fatal] RobotCraft server failed to start:", err);
  process.exit(1);
});
