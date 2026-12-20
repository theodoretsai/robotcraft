/**
 * RobotCraft server bootstrap: config -> SQLite store -> world -> scheduler ->
 * WebSocket gateway, periodic saves, and graceful shutdown.
 */
import { ROBOT_DEFS } from "shared";
import { runTurn } from "./agent/runner.ts";
import { TraceBus } from "./agent/tracer.ts";
import { loadConfig } from "./config.ts";
import type { Config } from "./contracts.ts";
import { Store } from "./db/store.ts";
import { startGateway } from "./game/gateway.ts";
import { Scheduler } from "./game/scheduler.ts";
import { WorldSim } from "./world/world.ts";

const CLIENT_URL = "http://localhost:5173";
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
  lines.push(`  Logger:  http://localhost:${config.port}/dashboard`);
  if (config.traceLogPath) lines.push(`  LogFile: ${config.traceLogPath}`);
  lines.push(`  Client:  ${CLIENT_URL}`);
  lines.push("============================================================");
  console.log(lines.join("\n"));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new Store(config.dbPath);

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

  const tracer = new TraceBus({
    store,
    jsonlPath: config.traceLogPath ?? null,
  });

  let gw: ReturnType<typeof startGateway> | undefined;
  const scheduler = new Scheduler({
    world,
    store,
    send: (m) => gw?.broadcast(m),
    runTurn,
    config,
    tracer,
  });

  gw = startGateway({
    world,
    scheduler,
    config,
    tracer,
    // Player build actions are recorded in the event log with turnId NULL.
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

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[shutdown] ${signal} received — stopping turn, saving world, exiting.`);
    clearInterval(saveTimer);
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
