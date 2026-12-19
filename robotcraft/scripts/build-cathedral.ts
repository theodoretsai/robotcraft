// Builds the "Cathedral of the Block" map save (128 x 128 x 128, 1 block = 1 m).
//
// Usage:  npx tsx scripts/build-cathedral.ts [dbPath]
// Default dbPath: server/data/robotcraft.db (backed up to robotcraft.db.bak first).
//
// The generated save contains a flattened hilltop plateau (y=23) above the
// seeded landscape, the full Gothic cathedral, the player on the parvis facing
// the west front, and the three robots beside the player.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BLOCKS, WORLD_SIZE } from "shared";
import { Store } from "../server/src/db/store.ts";
import { buildCathedralMap } from "../server/src/world/cathedral.ts";
import { WorldSim } from "../server/src/world/world.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const dbPath = path.resolve(process.argv[2] ?? path.join(repoRoot, "server", "data", "robotcraft.db"));

const started = Date.now();
const map = buildCathedralMap(1337);
const ms = Date.now() - started;

// ---- Sanity checks -----------------------------------------------------------
const sim = WorldSim.fromSave({
  seed: map.seed,
  size: map.size,
  rev: 1,
  blocks: map.blocks,
  robots: map.robots,
  player: map.player,
});
const issues: string[] = [];
const playerSupport = sim.getBlock(Math.floor(map.player.x), Math.floor(map.player.y) - 1, Math.floor(map.player.z));
if (!BLOCKS[playerSupport]?.solid) issues.push(`player is not standing on a solid block (id ${playerSupport})`);
if (sim.getBlock(Math.floor(map.player.x), Math.floor(map.player.y), Math.floor(map.player.z)) !== 0) {
  issues.push("player feet cell is not air");
}
for (const r of map.robots) {
  const below = sim.getBlock(r.x, r.y - 1, r.z);
  if (!BLOCKS[below]?.solid) issues.push(`${r.id} is not standing on a solid block`);
  if (sim.getBlock(r.x, r.y, r.z) !== 0 || sim.getBlock(r.x, r.y + 1, r.z) !== 0) {
    issues.push(`${r.id} feet/head cells are not air`);
  }
}

// ---- Write the save ----------------------------------------------------------
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
for (const suffix of ["-wal", "-shm"]) {
  const sidecar = dbPath + suffix;
  if (fs.existsSync(sidecar)) fs.rmSync(sidecar);
}
if (fs.existsSync(dbPath)) {
  const backup = `${dbPath}.bak`;
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(backup + suffix)) fs.rmSync(backup + suffix);
  }
  fs.renameSync(dbPath, backup);
  console.log(`backed up previous save -> ${backup}`);
}
const store = new Store(dbPath);
store.saveWorld({
  seed: map.seed,
  size: map.size,
  rev: 1,
  blocks: map.blocks,
  robots: map.robots,
  player: map.player,
});
store.close();

// ---- Report ------------------------------------------------------------------
let nonAir = 0;
for (let i = 0; i < map.blocks.length; i++) if (map.blocks[i] !== 0) nonAir++;
console.log(`Cathedral map built in ${ms} ms`);
console.log(`  world:  ${map.size.x} x ${map.size.y} x ${map.size.z} (default game world is ${WORLD_SIZE.x} x ${WORLD_SIZE.y} x ${WORLD_SIZE.z})`);
console.log(`  non-air cells: ${nonAir.toLocaleString()}`);
console.log(`  cells changed vs terrain: ${map.stats.placed.toLocaleString()}`);
const rows = Object.entries(map.stats.byBlock).sort((a, b) => b[1] - a[1]);
for (const [name, count] of rows) console.log(`    ${name.padEnd(14)} ${count.toLocaleString()}`);
console.log(`  player: ${map.player.name} @ (${map.player.x}, ${map.player.y}, ${map.player.z}) yaw ${map.player.yaw.toFixed(2)}`);
console.log(`  robots: ${map.robots.map((r) => `${r.name}@(${r.x},${r.y},${r.z})`).join(", ")}`);
console.log(`  saved -> ${dbPath}`);
if (issues.length > 0) {
  for (const issue of issues) console.error(`  ISSUE: ${issue}`);
  process.exitCode = 1;
} else {
  console.log("  sanity: player and robots are standing on solid ground");
}
