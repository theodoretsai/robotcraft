# Cathedral of the Block — a blueprint proof for RobotCraft

**What this is:** a complete Gothic cathedral built in the RobotCraft world at real-world scale (1 block = 1 metre), generated from one coherent blueprint in code — and the evidence for a design argument:

> LLMs fail at building in games not because they cannot design, but because of *how they are made to interact* with the world: each robot only sees a 9×9 patch around itself, has no global model of the thing it is building, and can only place one block per action. Give the design a single global representation and a way to execute it, and the same kind of model that writes a cathedral blueprint can get a cathedral built.

The cathedral itself is the existence proof (Claude Code authored the blueprint below directly, as a single structured design). The last section translates what made that possible into concrete changes to the robot tool surface.

**Files**

| File | Role |
|---|---|
| `robotcraft/server/src/world/cathedral.ts` | The blueprint: a deterministic, section-by-section generator (~1,400 lines) |
| `robotcraft/scripts/build-cathedral.ts` | Map builder: generates the map and writes the SQLite save (`server/data/robotcraft.db`) |
| `robotcraft/server/test/cathedral.test.ts` | 9 tests: dimensions, architecture, walkability, roof coverage, prompt size |
| `docs/cathedral/*.png` | Screenshots rendered by the actual game client (headless Chromium) |

---

## 1. See it

The current save in `robotcraft/server/data/robotcraft.db` **is** the cathedral map.

```bash
cd robotcraft
npm run dev            # server :8787 + client :5173
# open http://localhost:5173 — you spawn on the parvis facing the west front
```

- Walk forward (or click to capture the mouse) into the central portal; the nave, aisles, transept, choir, ambulatory and five chapels are all connected and walkable, with two transept portals as side exits.
- Rebuild the map at any time (backs up the old save to `robotcraft.db.bak`):

```bash
npm run map:cathedral
```

- **Spectator/screenshot camera** (client query parameters): `?hud=0&cam=x,y,z,yawDeg,pitchDeg` pins the player (feet position) and disables physics. `yaw=180` looks toward +Z (from the parvis toward the west front); positive `pitch` looks up. Examples used for the screenshots:

| Shot | URL suffix |
|---|---|
| West front from spawn | `?hud=0` |
| Crown view (front-top) | `?hud=0&cam=64,96,0,180,-31` |
| Parvis 3/4 | `?hud=0&cam=26,40,2,-154,-1` |
| Nave interior looking up | `?hud=0&cam=64,24,72,180,30` |
| Plan view (from above) | `?hud=0&cam=64,122,84,0,-88` |
| South elevation | `?hud=0&cam=116,32,84,90,6` |
| Apse from the south-east | `?hud=0&cam=106,58,142,55,-20` |
| Transept interior | `?hud=0&cam=50,24,104,-90,10` |

![West front from the player's spawn point](cathedral/01-west-front.png)

![Crown view: twin spires, gable, crossing flèche](cathedral/02-crown.png)

![Parvis and north-west corner](cathedral/03-parvis.png)

![Nave interior: arcade, triforium, clerestory, ribbed vault](cathedral/04-nave.png)

![Plan view](cathedral/05-plan.png)

![South elevation: flying buttresses, clerestory, aisle lancets](cathedral/06-south-side.png)

![Apse and radiating chapels](cathedral/07-apse.png)

![Transept interior with rose window and portal](cathedral/08-transept.png)

---

## 2. The map

| Property | Value |
|---|---|
| World | **128 × 128 × 160** blocks (default game world is 128 × 48 × 128) |
| Scale | 1 block = 1 metre |
| Setting | A walled-height hilltop plateau (top block y = 23) raised above the seeded landscape; 46 m paved parvis to the "north", natural hills and trees beyond the plateau |
| Footprint | 91 m long (z 47..137) × 60 m wide at the transept (x 34..93); nave 32 m wide overall, 12 m wide central vessel |
| Heights above the floor | aisle walls 16 m · arcade 14 m · triforium 15–18 m · clerestory windows 20–30 m · vault springing 30 m, crown 38 m · nave ridge 45 m · tower bodies 50 m · tower spires 78 m, gold crosses to 85 m · crossing flèche spire 95 m, gold cross to 102 m |
| Player spawn | (64, 24, 4.5), facing the west front; starter kit includes the new architectural blocks |
| Robots | Rusty, Bolt, Pip on the parvis beside the player |
| Blocks changed vs. terrain | 180,731 (of which ~54k architectural blocks) |
| Build time | ~30 ms deterministic (seed 1337) |

Architectural block ledger (placed by the blueprint):

| Block | Count | Used for |
|---|---|---|
| `stone_brick` | 28,312 | ashlar walls, piers, gables |
| `limestone` | 11,656 | tracery, ribs, arch rings, columns, moldings, pinnacle shafts |
| `slate` | 7,858 | roofs, spires, pinnacles, chapel half-domes |
| `gold` | 754 | crosses, bells, finials, ridge cresting, altar, rood cross |
| `glass_red / blue / gold / violet / white` | 4,048 | 12+ rose windows, clerestory, aisle, tower, transept, apse and chapel glazing |
| `cobblestone` | 1,262 | parvis grid, curbs, plinths |
| `leaves` / `log` | 708 | 12 cypresses along the parvis, 8 round trees on the plateau |

Ten new blocks were added to the shared registry for this map (`stone_brick`, `limestone`, `slate`, `gold`, `glass_blue`, `glass_red`, `glass_gold`, `glass_violet`, `glass_green`, `glass_white`), each with its own procedural 16×16 pixel-art texture (coursed ashlar, smooth carved limestone, blue-grey slate shingles, metallic gold, and leaded diamond-quarry stained glass). All are placeable and minable through the normal rules; the robots see them in the system prompt and observation legend like any other block.

---

## 3. The architectural program

Everything in the list below is in the map, built from the same blueprint.

**West front (z 30..43 design coords)**
- Twin 14 × 14 m towers with corner quoins, string courses, a blind-arcade band, paired 4-light lancets (three faces each), tall open belfries with golden bells, overhanging cornices, crenellated parapets, four corner pinnacles, and 28 m octagonal spires with eight limestone ribs and gold orb-and-cross finials.
- Central bay: open pointed **central portal** with a two-step limestone archivolt, the **Gallery of Kings** (projecting limestone ledges with a row of statues in front of dark niches), the **great rose window** (13 blocks across; gold boss, 8 ruby/sapphire inner petals, limestone tracery rings, 16 outer sapphire/gold/violet/white petals; a 2-block-thick screen flush with the façade and open behind so it also reads from the narthex), the **Grande Galerie** (open colonnade with back wall), and a pointed gable with a golden cross.
- Tower portals open into hollow tower ground rooms, which in turn open into the aisles.

**Nave — four 8 m bays (z 44..75)**
- Pointed arcade arches on limestone piers under a stone wall with limestone voussoir rings.
- A triforium band: string courses with a real 1-block-deep blind-arcade of niches on the nave face (they read as shadow).
- Two-light 6 m clerestory windows: stone mullion, ruby borders, sapphire glass, gold medallions, tracery head.
- Pointed barrel vault (webs `stone_brick`, ribs `limestone`): transverse arches at every bay boundary and diagonal ribs crossing each bay.
- Aisles (6 m wide) with their own small pointed ceilings, transverse ribs, an outward lancet window per bay, cobblestone plinths, 16 m outer walls with limestone cornices, and lean-to slate roofs hidden behind the parapet.

**Flying buttresses**
- Six straight buttresses per side (nave and choir): 4 × 2 m piers rising 21 m with limestone caps, pinnacles with slate spirelets and gold finials, and a limestone flyer arching from pier to clerestory wall over the aisle roof.
- Four radial flyers around the apse.

**Transept and crossing (z 76..89, arms x 34..93)**
- Fourteen-metre-deep arms with triforium bands and clerestory windows on both long walls; end walls with a **rose window**, an open pointed **portal** with limestone ring, and a gable topped with a golden cross.
- Pointed barrel vault along the arms with transverse ribs and a crossing star vault (diagonal ribs).
- **Crossing flèche**: octagonal slate lantern with limestone corner ribs, cornice, four tall lancet openings, a suspended gold bell, then an octagonal spire (limestone ribs, slate webs) rising to a gold orb and cross. Four smaller pinnacles anchor the crossing roof corners.

**Choir, apse, ambulatory and chapels (z 90..120)**
- One straight choir bay matching the nave section; the apse hemicycle: a ring wall pierced by arcade openings and five stained-glass clerestory sectors separated by six dressed-stone piers that carry the half-dome vault with radial ribs.
- Ambulatory ring with its own ribbed ceiling and lean-to slate roof.
- Five radiating chapels, each with a single tall outward lancet and a slate half-dome crowned by a small gold finial.
- Four radial buttresses with flyers and gold-tipped pinnacles.

**Floors and furnishings**
- Nave: 2 × 2 limestone/ashlar checks with a slate border and a **labyrinth medallion** at the centre.
- Crossing: checker of limestone/ashlar; transept arms 2 × 2 checks; choir limestone with slate borders; narthex 2 × 2 checks; apse concentric stone rings; tower rooms checked.
- Sanctuary: circular three-step predella, a gold-mensa high altar with two gold candlesticks, and a tall golden rood cross standing behind it.

**Grounds**
- 46 m parvis: cobblestone curb, limestone processional path with cobbled borders, stone-brick slab grid with cobble joints.
- Cypress avenue (six per side) flanking the parvis, eight round trees on the plateau flanks, natural terrain and trees outside the plateau, all below the plateau edge so nothing blocks the views.

---

## 4. How the blueprint is written

`server/src/world/cathedral.ts` is deliberately structured like a set of architectural drawings, not like a pile of block placements:

1. **Frame constants** at the top describe the building the way a plan and section would: plan strips (`ARC_N_X`, `AISLE_N_X`, `OUTER_N_X`, bay starts `NAVE_BAYS = [44, 52, 60, 68]`, transept, choir, apse centre), and vertical levels (`L_AISLE_WALL_TOP = 16`, `L_SPRING_VAULT = 30`, `VAULT_RISE = 8`, `L_EAVES = 37`…). All design work happens in these coordinates; a single `Z_OFF = 18` shifts the blueprint into the 160-deep map, which is how the parvis got its length without touching a single line of architecture.
2. **A `Blueprint` canvas** wraps the `Uint8Array` with `box(x0, x1, z0, z1, L0, L1, id)` — every architectural element is stated as an inclusive box in plan and levels.
3. **Parametric Gothic primitives** replace hand placement:
   - `archProfile(u, halfSpan)` — the pointed-arch curve (two circular arcs with centres offset by halfSpan/3), normalised to 0 at the springing and 1 at the crown;
   - `openingAlongX / openingAlongZ` — carve a pointed opening of any span/springing/rise through a wall and fill each cell with a supplied function (air for a door, `glassClerestory` for a window, `glass4` for a lancet);
   - `ringTrimAlongX / ringTrimAlongZ` — grow a 1-block limestone archivolt around an opening on every wall layer;
   - `roseColor(dx, dy, R)` — one function that paints a whole rose window (rings, petals, colours) scaled to any radius, used for the west and both transept roses;
   - `octagonMetric`, spire builders, buttress + flyer builders, chapel builders.
4. **Section builders run in construction order**: terrain → grounds → floors → nave elevation → apse → transept → west front → vaults → roofs → buttresses → flèche → furnishing. Each is a self-contained function reading the frame constants.
5. **Determinism**: no randomness outside the seeded terrain; two calls produce byte-identical worlds (asserted by a test).
6. **Verification is part of the blueprint workflow**: `server/test/cathedral.test.ts` checks the rose's glass palette, portal openings at walking height, spire and cross heights, arcade/triforium/clerestory positions, vault and roof levels, flèche top, transept roses and portals, no aisle wall crossing the transept arms, sanctuary furniture, a 17-point walkability BFS (parvis → portals → nave → crossing → choir → sanctuary; aisles, tower rooms, both transept arms and their exterior portals, ambulatory and a chapel), and a roof-coverage sweep that proves there are no open-to-sky holes over any interior walk cell. That is the loop that let the building be debugged: edit blueprint → rebuild in 30 ms → run tests → render four screenshots from `?cam=`.

The numbers: ~180k changed cells, ~54k architectural blocks, generated in ~30 ms. Getting the *proportions* right took iteration (e.g., aisle roofs originally overwrote the bottom of the clerestory windows because the outer wall was too low; the apse chapels first sealed themselves off from the ambulatory; the tower spires were first too squat). All of that was fixed at the level of the design description, not one block at a time.

---

## 5. Why the robots can't do this with the current tools

The contrast is the point of the experiment.

| | Blueprint (this map) | Robot with today's MCP tools |
|---|---|---|
| What the builder "sees" | The whole design: plan, section, elevations, symmetry axis | `observe(r)` — a (2r+1)² surface grid around itself, r ≤ 4, plus its inventory |
| Working memory | The blueprint file: every part can be referenced and edited | One turn's context; each prompt starts fresh, no memory of yesterday's construction |
| Action granularity | `box(...)`, `opening(...)`, `roseColor(...)` — an arch ring, a rose or a spire is one statement | `place(x, y, z, block)`: one block, within 4.5 m reach, adjacent to an existing block, costing 1 action |
| Budget for this building | ~54k blocks in 30 ms | 100 actions per robot turn → ~500+ turns if nothing failed; realistic attempts at a small hut already spend dozens of actions on travel and material gathering |
| Error detection | Unit tests + renders after every rebuild | Robot would notice a gap only by standing next to it and reading its 9×9 map |
| Materials | The map is loaded directly into the save | Robots must mine, craft and carry every block, one inventory tick at a time |

The robot isn't failing because it can't imagine a cathedral. It is failing because the interface only offers a myopic, single-block, single-turn view of a global, multi-turn, coordinated object.

---

## 6. What this implies for the robot tool surface

The blueprint experiment suggests concrete additions to RobotCraft (not yet implemented — this map is the proof that they are the right target):

1. **A blueprint as a first-class object.** A job no longer consists only of a prompt: the robot (or the player, or a designer) produces a *design document* on the server — named parts, dimensions, materials, symmetry rules, build order — expressed in a small DSL of architectural primitives (`box`, `wall_with_arches`, `pointed_opening`, `rose`, `spire`, `rib_vault`, `buttress_flyer`) with a coordinate frame anchored in the world. The primitives are validated by the world simulation before anything is placed, so the LLM still acts only through safe, checked operations.
2. **Design tools, free or cheap to call.** `design_set(part, spec)`, `design_edit`, `design_validate` (collisions with terrain, material totals, reachability of each part from the ground), `design_preview(part, view)` returning a compact section/elevation or ASCII slice, and `design_status` returning the built-vs-planned diff. These cost 0 actions: thinking should be free, like `observe` is today.
3. **Bulk construction tools.** A robot holding the required materials gets `build(part | cells, options)` (or `place_batch`) that places a validated set of cells atomically: the cost is proportional to blocks placed (e.g., 1 action per N blocks, or one action per primitive like `arch`, `window`, `rose`), and the server verifies reach, support/adjacency, and inventory. The visible result is the same as now — blocks appear over time with robot animations — but an LLM turn orchestrates parts instead of individual cubes.
4. **Global observation.** In addition to the local 9×9 grid, `observe` (or a new `survey`) should return an orthographic map and elevation/plan views of the job site (top-down block-letter map, height map, or a diff of planned vs. built), so the agent can reason about the whole structure it is creating.
5. **Delegation that scales with the design.** `ask_robot` already lets robots split work; with a blueprint the split becomes natural: each part has an owner, teammates work on separate bays/walls under a shared plan, and the player sees a real construction site instead of one robot pacing around a 3×3 hut.
6. **Cost model.** Either raise the per-turn budget and let `build` cost per primitive, or treat construction as a multi-turn project the robot resumes from the blueprint (cross-turn state lives in the job document, not in the model's context).

**Next experiment.** Implement (1)–(4) in miniature and ask a robot to build a small chapel (one bay, ~20 blocks up, one pointed door, one lancet window, a slate gable) from a blueprint it writes itself. The cathedral is the upper bound of what the design approach can produce; the chapel is the smallest test of whether a robot with blueprint tools can get there.

---

## 7. Verification

```bash
cd robotcraft
npm run typecheck        # shared + server + client
npm test                 # 165 tests, including 9 for the cathedral map
npm run build            # client production build
npm run map:cathedral    # regenerate server/data/robotcraft.db (backs up the old save)
```

The cathedral tests cover: dimensions and determinism; player/robot placement; west front (rose glass palette, thick rose screen, Gallery of Kings ledges, three open portals, 85 m twin spires and gold crosses, corner pinnacles); nave elevation (arcade opening and voussoir, triforium niches, two-light clerestory glazing and mullion, vault crown and diagonal ribs, roof ridge and gold cresting, aisle wall/lancet/roof, buttress pier/pinnacle/flyer); transept and crossing (flèche top and gold cross, bell, corner pinnacles, transept roof ridge, gables and crosses, both end roses and portals, no aisle wall crossing the arms); apse (arcade opening, clerestory glass, chapel interior/lancet/half-dome, sanctuary steps and gold altar, rood cross, radial buttress and pinnacle); 17-point walkability BFS; zero open-to-sky interior cells; new block registry entries (unique observation letters, placeable) and the system prompt reporting the true 128 × 128 × 160 world size.
