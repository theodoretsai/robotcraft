// End-to-end smoke test against a running server (ws://localhost:8787).
// Usage: node scripts/smoke-ws.mjs
import { inflateSync } from "node:zlib";

const URL = process.env.RC_WS ?? "ws://localhost:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const received = [];
let cursor = 0;
let ws;

function connect() {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(URL);
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(new Error("ws error: " + (e?.message ?? "connect failed")));
    ws.onmessage = (ev) => {
      try {
        received.push(JSON.parse(String(ev.data)));
      } catch (e) {
        received.push({ type: "__bad", raw: String(ev.data) });
      }
    };
  });
}

async function waitFor(pred, timeoutMs = 20000, label = "message") {
  const start = Date.now();
  while (true) {
    for (let i = cursor; i < received.length; i++) {
      const m = received[i];
      if (pred(m)) {
        cursor = i + 1;
        return m;
      }
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(25);
  }
}

function send(msg) {
  ws.send(JSON.stringify(msg));
}

let failures = 0;
function check(cond, msg) {
  if (cond) {
    console.log(`  ok  - ${msg}`);
  } else {
    failures++;
    console.log(`  FAIL - ${msg}`);
  }
}

const AIR = 0, BEDROCK = 1, STONE = 2, GRASS = 4, PLANKS = 8, COBBLESTONE = 9, LOG = 6;

async function main() {
  await connect();
  console.log("connected to", URL);

  // 1. snapshot
  const snap = await waitFor((m) => m.type === "snapshot", 15000, "snapshot");
  const { size } = snap;
  const blocks = new Uint8Array(inflateSync(Buffer.from(snap.blocksB64, "base64")));
  check(size.x === 128 && size.y === 48 && size.z === 128, `world size ${size.x}x${size.y}x${size.z}`);
  check(blocks.length === size.x * size.y * size.z, `blocks length ${blocks.length}`);
  const at = (x, y, z) => blocks[x + size.x * (z + size.z * y)];
  const topOf = (x, z) => {
    for (let y = size.y - 1; y >= 0; y--) {
      const b = at(x, y, z);
      if (b !== AIR) return { y, id: b };
    }
    return { y: -1, id: AIR };
  };

  const p = snap.player;
  console.log(`  player ${p.name} @ (${p.x}, ${p.y}, ${p.z}) inv=${JSON.stringify(p.inventory)}`);
  check(Math.abs(p.x - Math.floor(p.x) - 0.5) < 1e-6, "player spawns at column center");
  check(topOf(Math.floor(p.x), Math.floor(p.z)).id === GRASS, "player stands on grass");
  check(snap.robots.length === 3, `robots in snapshot: ${snap.robots.map((r) => r.name).join(", ")}`);
  for (const r of snap.robots) {
    const d = Math.max(Math.abs(r.x - Math.floor(p.x)), Math.abs(r.z - Math.floor(p.z)));
    console.log(`  robot ${r.id} (${r.name}) @ (${r.x}, ${r.y}, ${r.z}) facing ${r.facing}`);
    check(d <= 4, `${r.name} spawns next to the player (chebyshev ${d})`);
    check(at(r.x, r.y, r.z) === AIR && at(r.x, r.y + 1, r.z) === AIR, `${r.name} cells are clear`);
    check(at(r.x, r.y - 1, r.z) !== AIR, `${r.name} stands on solid ground`);
  }
  check(snap.turnCap === 100, `turnCap ${snap.turnCap}`);

  // 2. player building: place a block on the surface next to the player, then break it
  const px = Math.floor(p.x), pz = Math.floor(p.z);
  // pick a free surface cell next to the player, not occupied by a robot or the player
  const occupied = new Set();
  for (const r of snap.robots) {
    occupied.add(`${r.x},${r.y},${r.z}`);
    occupied.add(`${r.x},${r.y + 1},${r.z}`);
  }
  const eye = { x: p.x, y: p.y + 1.62, z: p.z };
  let cx = -1, cz = -1, placeY = -1;
  outer: for (let r = 1; r <= 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const tx = px + dx, tz = pz + dz;
        if (tx < 2 || tz < 2 || tx >= size.x - 2 || tz >= size.z - 2) continue;
        const y = topOf(tx, tz).y + 1;
        if (y >= size.y - 1 || at(tx, y, tz) !== AIR) continue;
        if (occupied.has(`${tx},${y},${tz}`)) continue;
        // must not intersect the player's AABB
        if (tx === px && tz === pz) continue;
        const dist = Math.hypot(tx + 0.5 - eye.x, y + 0.5 - eye.y, tz + 0.5 - eye.z);
        if (dist > 4.5) continue;
        cx = tx; cz = tz; placeY = y;
        break outer;
      }
    }
  }
  check(placeY > 0, `found place cell (${cx}, ${placeY}, ${cz})`);
  send({ type: "build_place", x: cx, y: placeY, z: cz, block: "planks" });
  const dPlace = await waitFor(
    (m) => m.type === "delta" && m.changes.some((c) => c.kind === "block" && c.x === cx && c.y === placeY && c.z === cz && c.id === PLANKS),
    5000,
    "place delta",
  );
  check(true, "server applied build_place -> block delta");
  // inventory delta may be in the same delta message or the next one
  let invChange = dPlace.changes.find((c) => c.kind === "inventory" && c.actor === "player");
  if (!invChange) {
    const invDelta = await waitFor(
      (m) => m.type === "delta" && m.changes.some((c) => c.kind === "inventory" && c.actor === "player"),
      5000,
      "inventory delta",
    );
    invChange = invDelta.changes.find((c) => c.kind === "inventory" && c.actor === "player");
  }
  check(invChange.items.planks === 31, `planks consumed: ${invChange.items.planks} left`);

  send({ type: "build_break", x: cx, y: placeY, z: cz });
  const dBreak = await waitFor(
    (m) => m.type === "delta" && m.changes.some((c) => c.kind === "block" && c.x === cx && c.y === placeY && c.z === cz && c.id === AIR),
    5000,
    "break delta",
  );
  check(true, "server applied build_break -> block delta");
  let invChange2 = dBreak.changes.find((c) => c.kind === "inventory" && c.actor === "player");
  if (!invChange2) {
    const invDelta2 = await waitFor(
      (m) => m.type === "delta" && m.changes.some((c) => c.kind === "inventory" && c.actor === "player"),
      5000,
      "inventory delta 2",
    );
    invChange2 = invDelta2.changes.find((c) => c.kind === "inventory" && c.actor === "player");
  }
  check(invChange2.items.planks === 32, `planks returned on break: ${invChange2.items.planks}`);

  // 3. invalid place (floating block far away) must be rejected
  send({ type: "build_place", x: cx, y: placeY + 6, z: cz + 1, block: "planks" });
  const rej = await waitFor((m) => m.type === "build_reject", 5000, "build_reject");
  check(rej.action === "place", `floating place rejected: ${rej.reason}`);

  // 4. robot turn via scripted brain (or claude if configured)
  const prompt = "Chop the nearest tree, turn the logs into planks, and place 2 planks.";
  const before = received.length;
  send({ type: "prompt", robotId: "robot_1", text: prompt });
  const started = await waitFor((m) => m.type === "turn" && m.phase === "started" && m.robotId === "robot_1", 10000, "turn started");
  const ended = await waitFor((m) => m.type === "turn" && m.phase === "ended" && m.turnId === started.turnId, 60000, "turn ended");
  const slice = received.slice(before);
  const steps = slice.filter((m) => m.type === "turn" && m.phase === "step");
  const deltas = slice.filter((m) => m.type === "delta");
  console.log(`  turn ${started.turnId}: actions=${ended.actionsUsed} steps=${steps.length} deltas=${deltas.length}`);
  for (const st of steps) console.log(`    ${st.ok ? "+" : "x"} [${st.tool}${st.cost ? " -1" : ""}] ${st.summary}`);
  console.log(`  reply: ${ended.reply}`);
  check(ended.actionsUsed <= snap.turnCap, `actionsUsed ${ended.actionsUsed} <= ${snap.turnCap}`);
  check(steps.some((s) => s.tool === "mine" && s.ok), "robot mined something through MCP");
  check(steps.some((s) => s.tool === "craft" && s.ok), "robot crafted through MCP");
  check(deltas.some((d) => d.changes.some((c) => c.kind === "block")), "world received block deltas from robot");
  check(typeof ended.reply === "string" && ended.reply.length > 0, "robot produced a reply");

  // 5. queue: two prompts while the first robot is still finishing -> FIFO order respected
  send({ type: "prompt", robotId: "robot_2", text: "Look around and say hello to the player." });
  send({ type: "prompt", robotId: "robot_3", text: "Look around and say hello to the player." });
  const e2 = await waitFor((m) => m.type === "turn" && m.phase === "ended" && m.robotId === "robot_2", 60000, "robot_2 ended");
  const e3 = await waitFor((m) => m.type === "turn" && m.phase === "ended" && m.robotId === "robot_3", 60000, "robot_3 ended");
  check(received.indexOf(e2) < received.indexOf(e3), "queued turns ran in FIFO order (robot_2 before robot_3)");
  check(e2.reply.length > 0 && e3.reply.length > 0, `replies: "${e2.reply}" | "${e3.reply}"`);

  console.log(failures === 0 ? "\nSMOKE PASS" : `\nSMOKE FAIL (${failures} failures)`);
  ws.close();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("SMOKE ERROR:", e.message);
  try {
    ws?.close();
  } catch {}
  process.exit(1);
});
