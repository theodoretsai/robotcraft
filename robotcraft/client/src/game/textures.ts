import * as THREE from "three";
import {
  AIR,
  BEDROCK,
  BLOCKS,
  BLOCK_BY_NAME,
  COAL_ORE,
  COBBLESTONE,
  DIRT,
  GLASS_BLUE,
  GLASS_GOLD,
  GLASS_GREEN,
  GLASS_RED,
  GLASS_VIOLET,
  GLASS_WHITE,
  GOLD,
  GRASS,
  IRON_ORE,
  LEAVES,
  LIMESTONE,
  LOG,
  PLANKS,
  SAND,
  SLATE,
  STONE,
  STONE_BRICK,
} from "shared";

/**
 * Procedural 16x16 pixel-art block textures.
 *
 * All tiles are drawn deterministically (hash noise + seeded PRNG) on offscreen
 * canvases, packed into a single atlas texture, and exposed to the chunk mesher
 * via `uvFor`. The UI hotbar uses `getBlockIconDataURL` / `getBlockColor`.
 */

export type BlockFace = "top" | "side" | "bottom";
export type UVRect = [number, number, number, number];
export type TileName =
  | "bedrock"
  | "stone"
  | "dirt"
  | "grass_top"
  | "grass_side"
  | "sand"
  | "log_side"
  | "log_top"
  | "leaves"
  | "planks"
  | "cobblestone"
  | "coal_ore"
  | "iron_ore"
  | "stone_brick"
  | "limestone"
  | "slate"
  | "gold"
  | "glass_blue"
  | "glass_red"
  | "glass_gold"
  | "glass_violet"
  | "glass_green"
  | "glass_white";

export interface Atlas {
  texture: THREE.CanvasTexture;
  /** Returns [u0, v0, u1, v1] for a block face, already inset slightly to avoid bleeding. Do not mutate. */
  uvFor(blockId: number, face: BlockFace): UVRect;
}

export const TILE_SIZE = 16;
export const ATLAS_COLS = 8;
export const ATLAS_ROWS = 5;
/** Inset applied to every tile UV rect, in atlas space, to prevent bleeding between tiles. */
const UV_INSET = 0.002;

// ---------------------------------------------------------------------------
// Deterministic noise helpers
// ---------------------------------------------------------------------------

type RGB = [number, number, number];

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function scale(c: RGB, f: number): RGB {
  return [clampByte(c[0] * f), clampByte(c[1] * f), clampByte(c[2] * f)];
}

function jitter(c: RGB, amt: number, rnd: () => number): RGB {
  return [
    clampByte(c[0] + (rnd() * 2 - 1) * amt),
    clampByte(c[1] + (rnd() * 2 - 1) * amt),
    clampByte(c[2] + (rnd() * 2 - 1) * amt),
  ];
}

/** Integer 2D hash → [0, 1). Deterministic across runs. */
function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Small fast seeded PRNG. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface TileCanvas {
  set(x: number, y: number, c: RGB): void;
  get(x: number, y: number): RGB;
}

function makeTile(seed: number, draw: (t: TileCanvas, rnd: () => number) => void): HTMLCanvasElement {
  const size = TILE_SIZE;
  const data = new Uint8ClampedArray(size * size * 4);
  const set = (x: number, y: number, c: RGB): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    data[i] = c[0];
    data[i + 1] = c[1];
    data[i + 2] = c[2];
    data[i + 3] = 255;
  };
  const get = (x: number, y: number): RGB => {
    const xx = Math.max(0, Math.min(size - 1, x));
    const yy = Math.max(0, Math.min(size - 1, y));
    const i = (yy * size + xx) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  draw({ set, get }, mulberry32(seed));
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.putImageData(new ImageData(data, size, size), 0, 0);
  return canvas;
}

// ---------------------------------------------------------------------------
// Shared tile painters
// ---------------------------------------------------------------------------

function drawStoneBase(t: TileCanvas, rnd: () => number, seed: number): void {
  const base: RGB = [140, 140, 146];
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const coarse = hash2(x >> 1, y >> 1, seed) - 0.5;
      const f = 1 + coarse * 0.07 + (rnd() - 0.5) * 0.045;
      t.set(x, y, scale(base, f));
    }
  }
  // darker / lighter speckle patches
  for (let i = 0; i < 9; i++) {
    const x = Math.floor(rnd() * 15);
    const y = Math.floor(rnd() * 15);
    const dark = rnd() < 0.6;
    const c: RGB = dark ? [114, 114, 120] : [164, 164, 170];
    const w = rnd() < 0.45 ? 2 : 1;
    const h = rnd() < 0.3 ? 2 : 1;
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) t.set(x + dx, y + dy, jitter(c, 4, rnd));
    }
  }
  // a few darker crack marks
  for (let i = 0; i < 3; i++) {
    const x = Math.floor(rnd() * 14);
    const y = Math.floor(rnd() * 16);
    t.set(x, y, [106, 106, 112]);
    if (rnd() < 0.6) t.set(x + 1, y, [112, 112, 118]);
  }
}

function drawOre(t: TileCanvas, rnd: () => number, seed: number, colors: [RGB, RGB, RGB], blobs: number): void {
  drawStoneBase(t, rnd, seed);
  const shapes: Array<Array<[number, number]>> = [
    [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ],
    [
      [0, 0],
      [1, 0],
      [2, 0],
      [1, 1],
    ],
    [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [1, 2],
    ],
    [
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 1],
    ],
  ];
  const used: Array<[number, number]> = [];
  for (let b = 0; b < blobs; b++) {
    let cx = 1 + Math.floor(rnd() * 11);
    let cy = 1 + Math.floor(rnd() * 11);
    for (let attempt = 0; attempt < 10; attempt++) {
      cx = 1 + Math.floor(rnd() * 11);
      cy = 1 + Math.floor(rnd() * 11);
      let ok = true;
      for (const [ux, uy] of used) {
        if (Math.abs(ux - cx) < 3 && Math.abs(uy - cy) < 3) {
          ok = false;
          break;
        }
      }
      if (ok) break;
    }
    used.push([cx, cy]);
    const shape = shapes[Math.floor(rnd() * shapes.length)];
    for (const [dx, dy] of shape) {
      t.set(cx + dx, cy + dy, jitter(colors[Math.floor(rnd() * 2)], 5, rnd));
    }
    t.set(cx, cy, colors[2]);
    t.set(cx + 1, cy + 1, jitter(colors[0], 3, rnd));
  }
}

/** Stained glass: diamond quarries of a colour, separated by dark lead cames. */
function drawStainedGlass(t: TileCanvas, rnd: () => number, palette: RGB[], seed: number): void {
  const lead: RGB = [26, 24, 34];
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const a = (x + y) % 6;
      const b = (x - y + 18) % 6;
      if (a === 0 || b === 0) {
        t.set(x, y, jitter(lead, 5, rnd));
        continue;
      }
      const pa = Math.floor((x + y) / 6);
      const pb = Math.floor((x - y + 18) / 6);
      const idx = Math.floor(hash2(pa, pb, seed) * palette.length) % palette.length;
      const f = 0.9 + hash2(x, y, seed + 7) * 0.22;
      t.set(x, y, scale(palette[idx], f));
    }
  }
}

// ---------------------------------------------------------------------------
// Tile definitions
// ---------------------------------------------------------------------------

const TILE_ORDER: TileName[] = [
  "bedrock",
  "stone",
  "dirt",
  "grass_top",
  "grass_side",
  "sand",
  "log_side",
  "log_top",
  "leaves",
  "planks",
  "cobblestone",
  "coal_ore",
  "iron_ore",
  "stone_brick",
  "limestone",
  "slate",
  "gold",
  "glass_blue",
  "glass_red",
  "glass_gold",
  "glass_violet",
  "glass_green",
  "glass_white",
];

const TILE_PAINTERS: Record<TileName, () => HTMLCanvasElement> = {
  bedrock: () =>
    makeTile(101, (t, rnd) => {
      const pal: RGB[] = [
        [24, 24, 28],
        [38, 38, 43],
        [52, 52, 58],
        [68, 68, 76],
        [88, 88, 98],
      ];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const h = hash2(x >> 1, y >> 1, 1017) * 0.72 + hash2(x, y, 1018) * 0.28;
          const idx = h < 0.24 ? 0 : h < 0.52 ? 1 : h < 0.76 ? 2 : h < 0.92 ? 3 : 4;
          t.set(x, y, pal[idx]);
        }
      }
      // dark blocky cracks
      for (let i = 0; i < 8; i++) {
        const x = Math.floor(rnd() * 15);
        const y = Math.floor(rnd() * 16);
        t.set(x, y, [15, 15, 18]);
        t.set(x + 1, y, [15, 15, 18]);
      }
      // a few lighter chips
      for (let i = 0; i < 3; i++) {
        const x = Math.floor(rnd() * 14);
        const y = Math.floor(rnd() * 16);
        t.set(x, y, pal[4]);
        t.set(x + 1, y, pal[4]);
      }
    }),

  stone: () => makeTile(201, (t, rnd) => drawStoneBase(t, rnd, 2011)),

  dirt: () =>
    makeTile(301, (t, rnd) => {
      const pal: RGB[] = [
        [114, 79, 48],
        [124, 87, 54],
        [106, 72, 43],
        [134, 97, 62],
        [98, 66, 39],
      ];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const h = hash2(x >> 1, y >> 1, 3011) * 0.55 + rnd() * 0.45;
          t.set(x, y, pal[Math.min(pal.length - 1, Math.floor(h * pal.length))]);
        }
      }
      // pebbles
      for (let i = 0; i < 7; i++) {
        const x = Math.floor(rnd() * 15);
        const y = Math.floor(rnd() * 15);
        const c: RGB = rnd() < 0.5 ? [156, 132, 102] : [86, 58, 34];
        t.set(x, y, c);
        if (rnd() < 0.6) t.set(x + 1, y, c);
        if (rnd() < 0.3) t.set(x, y + 1, c);
      }
    }),

  grass_top: () =>
    makeTile(401, (t, rnd) => {
      const pal: RGB[] = [
        [74, 142, 48],
        [86, 158, 56],
        [68, 132, 44],
        [97, 170, 64],
        [80, 150, 52],
      ];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const h = hash2(x >> 1, y >> 1, 4011) * 0.6 + rnd() * 0.4;
          t.set(x, y, pal[Math.min(pal.length - 1, Math.floor(h * pal.length))]);
        }
      }
      for (let i = 0; i < 10; i++) {
        t.set(Math.floor(rnd() * 16), Math.floor(rnd() * 16), [116, 190, 82]);
      }
      for (let i = 0; i < 6; i++) {
        t.set(Math.floor(rnd() * 16), Math.floor(rnd() * 16), [56, 112, 38]);
      }
    }),

  grass_side: () =>
    makeTile(402, (t, rnd) => {
      const dirtPal: RGB[] = [
        [114, 79, 48],
        [124, 87, 54],
        [106, 72, 43],
        [134, 97, 62],
        [98, 66, 39],
      ];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const h = hash2(x >> 1, y >> 1, 4021) * 0.55 + rnd() * 0.45;
          t.set(x, y, dirtPal[Math.min(dirtPal.length - 1, Math.floor(h * dirtPal.length))]);
        }
      }
      for (let i = 0; i < 5; i++) {
        const x = Math.floor(rnd() * 15);
        const y = 6 + Math.floor(rnd() * 9);
        const c: RGB = rnd() < 0.5 ? [156, 132, 102] : [86, 58, 34];
        t.set(x, y, c);
        if (rnd() < 0.5) t.set(x + 1, y, c);
      }
      const grassPal: RGB[] = [
        [74, 142, 48],
        [88, 160, 58],
        [68, 134, 44],
        [98, 172, 66],
        [82, 152, 52],
      ];
      // green strip across the top (~4px), with a ragged lower edge
      for (let x = 0; x < 16; x++) {
        const depth = 3 + (hash2(x, 0, 4022) < 0.45 ? 1 : 0) + (x % 5 === 2 ? 1 : 0);
        for (let y = 0; y < depth; y++) {
          const c = grassPal[Math.floor(rnd() * grassPal.length)];
          t.set(x, y, y === 0 && rnd() < 0.4 ? scale(c, 1.1) : c);
        }
        // darker fringe where grass meets dirt
        t.set(x, depth, scale(t.get(x, depth), 0.78));
      }
    }),

  sand: () =>
    makeTile(501, (t, rnd) => {
      const pal: RGB[] = [
        [224, 212, 154],
        [214, 200, 140],
        [234, 224, 172],
        [206, 192, 130],
        [228, 216, 160],
      ];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const h = hash2(x >> 1, y >> 1, 5011) * 0.6 + rnd() * 0.4;
          t.set(x, y, pal[Math.min(pal.length - 1, Math.floor(h * pal.length))]);
        }
      }
      for (let i = 0; i < 9; i++) {
        const c: RGB = rnd() < 0.6 ? [244, 236, 192] : [194, 178, 116];
        t.set(Math.floor(rnd() * 16), Math.floor(rnd() * 16), c);
      }
    }),

  log_side: () =>
    makeTile(601, (t, rnd) => {
      const cols: RGB[] = [
        [84, 60, 34],
        [104, 72, 42],
        [120, 86, 48],
        [94, 66, 37],
        [112, 78, 44],
      ];
      const colBase: RGB[] = [];
      for (let x = 0; x < 16; x++) {
        const seam = x === 2 || x === 3 || x === 8 || x === 12;
        const h = hash2(x, 0, 6011);
        colBase.push(seam ? [68, 47, 26] : cols[Math.floor(h * cols.length)]);
      }
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const seg = hash2(x, y >> 2, 6012);
          const f = 0.86 + 0.26 * seg + (rnd() - 0.5) * 0.08;
          t.set(x, y, scale(colBase[x], f));
        }
      }
      // bark highlights
      for (let i = 0; i < 6; i++) {
        const x = Math.floor(rnd() * 16);
        const y = Math.floor(rnd() * 14);
        t.set(x, y, scale(colBase[x], 1.22));
        t.set(x, y + 1, scale(colBase[x], 1.16));
      }
      // a knot
      t.set(10, 5, [58, 40, 22]);
      t.set(11, 5, [58, 40, 22]);
      t.set(10, 6, [58, 40, 22]);
      t.set(11, 6, [78, 54, 30]);
      t.set(9, 6, [70, 48, 27]);
    }),

  log_top: () =>
    makeTile(602, (t, rnd) => {
      const bark: RGB = [84, 60, 34];
      const dark: RGB = [140, 104, 62];
      const light: RGB = [178, 138, 86];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const r = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5));
          if (r > 6.5) {
            t.set(x, y, jitter(bark, 8, rnd));
          } else {
            const ring = Math.floor(r);
            const base = ring % 2 === 0 ? dark : light;
            t.set(x, y, jitter(base, 6, rnd));
          }
        }
      }
      // a couple of ring breaks
      t.set(3, 7, [128, 94, 56]);
      t.set(12, 8, [128, 94, 56]);
    }),

  leaves: () =>
    makeTile(701, (t, rnd) => {
      const base: RGB = [56, 132, 50];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const f = 0.9 + 0.2 * hash2(x >> 1, y >> 1, 7011) + (rnd() - 0.5) * 0.08;
          t.set(x, y, scale(base, f));
        }
      }
      const lightPal: RGB[] = [
        [88, 172, 74],
        [100, 184, 82],
        [80, 162, 66],
      ];
      const darkPal: RGB[] = [
        [34, 92, 32],
        [42, 102, 38],
        [28, 78, 28],
      ];
      for (let i = 0; i < 9; i++) {
        const x = Math.floor(rnd() * 14);
        const y = Math.floor(rnd() * 14);
        const pal = rnd() < 0.55 ? lightPal : darkPal;
        const c = pal[Math.floor(rnd() * pal.length)];
        const w = 2 + (rnd() < 0.5 ? 1 : 0);
        const h = 2 + (rnd() < 0.35 ? 1 : 0);
        for (let dy = 0; dy < h; dy++) {
          for (let dx = 0; dx < w; dx++) {
            if (rnd() < 0.85) t.set(x + dx, y + dy, jitter(c, 5, rnd));
          }
        }
      }
      for (let i = 0; i < 8; i++) {
        t.set(Math.floor(rnd() * 16), Math.floor(rnd() * 16), [26, 72, 26]);
      }
    }),

  planks: () =>
    makeTile(801, (t, rnd) => {
      const boards: RGB[] = [
        [181, 138, 78],
        [171, 128, 71],
        [189, 147, 87],
        [176, 133, 75],
      ];
      for (let b = 0; b < 4; b++) {
        const y0 = b * 4;
        const base = boards[b];
        for (let y = y0; y < y0 + 4; y++) {
          for (let x = 0; x < 16; x++) {
            let f: number;
            if (y === y0) f = 1.07;
            else if (y === y0 + 3) f = 0.8;
            else f = 0.96 + 0.08 * hash2(x >> 1, y, 8011 + b);
            t.set(x, y, scale(base, f + (rnd() - 0.5) * 0.03));
          }
        }
        // vertical board seam + nail
        const sx = 2 + Math.floor(rnd() * 12);
        for (let y = y0; y < y0 + 4; y++) t.set(sx, y, [116, 82, 44]);
        for (let y = y0; y < y0 + 3; y++) t.set(sx + 1, y, scale(base, 0.86));
        t.set(sx - 1, y0 + 1, scale(base, 0.7));
      }
    }),

  cobblestone: () =>
    makeTile(901, (t, rnd) => {
      interface Cell {
        x: number;
        y: number;
        c: RGB;
      }
      const pal: RGB[] = [
        [138, 138, 144],
        [127, 127, 133],
        [150, 150, 156],
        [133, 133, 138],
        [120, 120, 127],
        [144, 144, 150],
      ];
      const cells: Cell[] = [];
      for (let gy = 0; gy < 4; gy++) {
        for (let gx = 0; gx < 4; gx++) {
          cells.push({
            x: gx * 4 + 2 + (rnd() - 0.5) * 2.2,
            y: gy * 4 + 2 + (rnd() - 0.5) * 2.2,
            c: pal[Math.floor(rnd() * pal.length)],
          });
        }
      }
      const mortar: RGB = [76, 76, 82];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          let d1 = Infinity;
          let d2 = Infinity;
          let best = 0;
          for (let i = 0; i < cells.length; i++) {
            const c = cells[i];
            let dx = Math.abs(x + 0.5 - c.x);
            if (dx > 8) dx = 16 - dx;
            let dy = Math.abs(y + 0.5 - c.y);
            if (dy > 8) dy = 16 - dy;
            const d = dx * dx + dy * dy;
            if (d < d1) {
              d2 = d1;
              d1 = d;
              best = i;
            } else if (d < d2) {
              d2 = d;
            }
          }
          const edge = Math.sqrt(d2) - Math.sqrt(d1);
          if (edge < 1.15) {
            t.set(x, y, jitter(mortar, 4, rnd));
          } else {
            const cc = cells[best];
            const hl = (y + 0.5 < cc.y ? 0.045 : -0.035) + (x + 0.5 < cc.x ? 0.045 : -0.035);
            t.set(x, y, scale(cc.c, 1 + hl + (rnd() - 0.5) * 0.06));
          }
        }
      }
    }),

  coal_ore: () =>
    makeTile(1001, (t, rnd) =>
      drawOre(
        t,
        rnd,
        10011,
        [
          [28, 28, 32],
          [42, 42, 48],
          [72, 72, 82],
        ],
        6,
      ),
    ),

  iron_ore: () =>
    makeTile(1101, (t, rnd) =>
      drawOre(
        t,
        rnd,
        11011,
        [
          [208, 158, 114],
          [188, 137, 94],
          [240, 204, 170],
        ],
        6,
      ),
    ),

  stone_brick: () =>
    makeTile(1201, (t, rnd) => {
      // Pale limestone ashlar in running bond: 4 courses of 4px, bricks 8px wide.
      const base: RGB = [196, 188, 170];
      const mortar: RGB = [132, 124, 110];
      for (let y = 0; y < 16; y++) {
        const course = Math.floor(y / 4);
        const ly = y % 4;
        const offset = course % 2 === 0 ? 0 : 4;
        for (let x = 0; x < 16; x++) {
          const bx = (x + offset) % 8;
          const brick = Math.floor((x + offset) / 8) + course * 2;
          const tone = 0.93 + hash2(brick, course, 1201) * 0.12;
          let c: RGB;
          if (ly === 3 || bx === 7) {
            c = jitter(mortar, 4, rnd);
          } else {
            let f = tone + (rnd() - 0.5) * 0.05;
            if (ly === 0) f += 0.055; // lit top edge of each brick
            if (bx === 0) f -= 0.035; // shaded left edge
            c = scale(base, f);
          }
          t.set(x, y, c);
        }
      }
      // weathering specks
      for (let i = 0; i < 8; i++) {
        const x = Math.floor(rnd() * 16);
        const y = Math.floor(rnd() * 16);
        t.set(x, y, scale(t.get(x, y), rnd() < 0.5 ? 0.92 : 1.07));
      }
    }),

  limestone: () =>
    makeTile(1301, (t, rnd) => {
      // Smooth carved pale stone for tracery, ribs, columns and statuary.
      const base: RGB = [214, 206, 186];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const f = 0.965 + 0.06 * hash2(x >> 1, y >> 1, 13011) + (rnd() - 0.5) * 0.028;
          t.set(x, y, scale(base, f));
        }
      }
      // soft diagonal chisel veining
      for (let i = 0; i < 4; i++) {
        let vx = Math.floor(rnd() * 16);
        let vy = Math.floor(rnd() * 16);
        const light = rnd() < 0.55;
        const len = 3 + Math.floor(rnd() * 4);
        for (let s = 0; s < len; s++) {
          t.set(vx, vy, scale(t.get(vx, vy), light ? 1.06 : 0.93));
          vx += 1;
          vy += rnd() < 0.6 ? 1 : 0;
        }
      }
      // bevel: lit top row, shaded bottom row
      for (let x = 0; x < 16; x++) {
        t.set(x, 0, scale(t.get(x, 0), 1.07));
        t.set(x, 15, scale(t.get(x, 15), 0.9));
      }
    }),

  slate: () =>
    makeTile(1401, (t, rnd) => {
      // Blue-grey roof shingles: 4 overlapping rows of 4px, offset every other row.
      const pal: RGB[] = [
        [62, 76, 102],
        [52, 65, 90],
        [74, 90, 120],
        [45, 57, 80],
        [68, 83, 110],
      ];
      for (let y = 0; y < 16; y++) {
        const row = Math.floor(y / 4);
        const ly = y % 4;
        const off = row % 2 === 0 ? 0 : 2;
        for (let x = 0; x < 16; x++) {
          const sx = (x + off) % 4;
          const shingle = Math.floor((x + off) / 4) + row * 5;
          const base = pal[Math.floor(hash2(shingle, row, 14011) * pal.length) % pal.length];
          let f = 0.94 + hash2(x, y, 14012) * 0.12 + (rnd() - 0.5) * 0.04;
          if (sx === 3) f *= 0.68; // vertical gap between shingles
          if (ly === 3) f *= 0.6; // shadow under the overlapping row above
          if (ly === 0) f *= 1.18; // lit lip of each shingle
          t.set(x, y, scale(base, f));
        }
      }
    }),

  gold: () =>
    makeTile(1501, (t, rnd) => {
      const base: RGB = [240, 192, 62];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const sheen = 0.5 + 0.5 * Math.sin(((x + y) % 8) * ((Math.PI * 2) / 8));
          const f = 0.82 + 0.3 * sheen + (rnd() - 0.5) * 0.05;
          t.set(x, y, scale(base, f));
        }
      }
      // bright diagonal glints
      for (let i = 0; i < 5; i++) {
        const x = Math.floor(rnd() * 14);
        const y = Math.floor(rnd() * 14);
        t.set(x, y, [255, 238, 152]);
        t.set(x + 1, y + 1, [255, 228, 128]);
      }
      // darker lower edge for solidity
      for (let x = 0; x < 16; x++) {
        t.set(x, 15, scale(t.get(x, 15), 0.72));
        t.set(x, 0, scale(t.get(x, 0), 1.1));
      }
    }),

  glass_blue: () =>
    makeTile(1601, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [36, 78, 196],
        [48, 98, 222],
        [28, 60, 168],
        [64, 120, 238],
        [40, 86, 210],
      ], 16011),
    ),

  glass_red: () =>
    makeTile(1701, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [190, 38, 46],
        [214, 52, 58],
        [160, 28, 38],
        [228, 74, 64],
        [176, 44, 52],
      ], 17011),
    ),

  glass_gold: () =>
    makeTile(1801, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [236, 178, 44],
        [250, 204, 72],
        [208, 148, 30],
        [255, 222, 110],
        [226, 166, 38],
      ], 18011),
    ),

  glass_violet: () =>
    makeTile(1901, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [126, 62, 196],
        [148, 82, 218],
        [104, 48, 168],
        [170, 104, 236],
        [136, 72, 206],
      ], 19011),
    ),

  glass_green: () =>
    makeTile(2001, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [38, 148, 88],
        [52, 170, 104],
        [28, 122, 72],
        [70, 190, 120],
        [44, 158, 96],
      ], 20011),
    ),

  glass_white: () =>
    makeTile(2101, (t, rnd) =>
      drawStainedGlass(t, rnd, [
        [224, 230, 246],
        [238, 242, 255],
        [204, 214, 238],
        [246, 246, 236],
        [230, 236, 250],
      ], 21011),
    ),
};

// ---------------------------------------------------------------------------
// Block → tile mapping
// ---------------------------------------------------------------------------

const BLOCK_TILES: Record<number, Record<BlockFace, TileName>> = {
  [BEDROCK]: { top: "bedrock", side: "bedrock", bottom: "bedrock" },
  [STONE]: { top: "stone", side: "stone", bottom: "stone" },
  [DIRT]: { top: "dirt", side: "dirt", bottom: "dirt" },
  [GRASS]: { top: "grass_top", side: "grass_side", bottom: "dirt" },
  [SAND]: { top: "sand", side: "sand", bottom: "sand" },
  [LOG]: { top: "log_top", side: "log_side", bottom: "log_top" },
  [LEAVES]: { top: "leaves", side: "leaves", bottom: "leaves" },
  [PLANKS]: { top: "planks", side: "planks", bottom: "planks" },
  [COBBLESTONE]: { top: "cobblestone", side: "cobblestone", bottom: "cobblestone" },
  [COAL_ORE]: { top: "coal_ore", side: "coal_ore", bottom: "coal_ore" },
  [IRON_ORE]: { top: "iron_ore", side: "iron_ore", bottom: "iron_ore" },
  [STONE_BRICK]: { top: "stone_brick", side: "stone_brick", bottom: "stone_brick" },
  [LIMESTONE]: { top: "limestone", side: "limestone", bottom: "limestone" },
  [SLATE]: { top: "slate", side: "slate", bottom: "slate" },
  [GOLD]: { top: "gold", side: "gold", bottom: "gold" },
  [GLASS_BLUE]: { top: "glass_blue", side: "glass_blue", bottom: "glass_blue" },
  [GLASS_RED]: { top: "glass_red", side: "glass_red", bottom: "glass_red" },
  [GLASS_GOLD]: { top: "glass_gold", side: "glass_gold", bottom: "glass_gold" },
  [GLASS_VIOLET]: { top: "glass_violet", side: "glass_violet", bottom: "glass_violet" },
  [GLASS_GREEN]: { top: "glass_green", side: "glass_green", bottom: "glass_green" },
  [GLASS_WHITE]: { top: "glass_white", side: "glass_white", bottom: "glass_white" },
};

const TILE_INDEX: Record<string, number> = Object.fromEntries(TILE_ORDER.map((n, i) => [n, i]));

let tileCache: Map<TileName, HTMLCanvasElement> | null = null;

function getTiles(): Map<TileName, HTMLCanvasElement> {
  if (!tileCache) {
    const map = new Map<TileName, HTMLCanvasElement>();
    for (const name of TILE_ORDER) map.set(name, TILE_PAINTERS[name]());
    tileCache = map;
  }
  return tileCache;
}

// ---------------------------------------------------------------------------
// Atlas
// ---------------------------------------------------------------------------

function computeUVRect(tileName: TileName): UVRect {
  const idx = TILE_INDEX[tileName] ?? 0;
  const col = idx % ATLAS_COLS;
  const row = Math.floor(idx / ATLAS_COLS);
  const u0 = col / ATLAS_COLS;
  const u1 = (col + 1) / ATLAS_COLS;
  // CanvasTexture has flipY = true: canvas row 0 sits at the top (v = 1).
  const vTop = 1 - row / ATLAS_ROWS;
  const vBottom = 1 - (row + 1) / ATLAS_ROWS;
  return [u0 + UV_INSET, vBottom + UV_INSET, u1 - UV_INSET, vTop - UV_INSET];
}

/**
 * Paints all tiles into one atlas canvas and returns a NearestFiltered
 * CanvasTexture plus a UV lookup. Each call creates a fresh texture.
 */
export function createAtlas(): Atlas {
  const tiles = getTiles();
  const canvas = document.createElement("canvas");
  canvas.width = TILE_SIZE * ATLAS_COLS;
  canvas.height = TILE_SIZE * ATLAS_ROWS;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.imageSmoothingEnabled = false;
  for (let i = 0; i < TILE_ORDER.length; i++) {
    const tile = tiles.get(TILE_ORDER[i]);
    if (!tile) continue;
    const col = i % ATLAS_COLS;
    const row = Math.floor(i / ATLAS_COLS);
    ctx.drawImage(tile, col * TILE_SIZE, row * TILE_SIZE);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  // Precompute the UV rect for every (block, face) pair. Shared, immutable tuples.
  const table: UVRect[][] = [];
  for (let id = 0; id < BLOCKS.length; id++) {
    const mapping = BLOCK_TILES[id] ?? BLOCK_TILES[STONE];
    table.push([computeUVRect(mapping.top), computeUVRect(mapping.side), computeUVRect(mapping.bottom)]);
  }
  const faceIndex: Record<BlockFace, number> = { top: 0, side: 1, bottom: 2 };

  return {
    texture,
    uvFor(blockId: number, face: BlockFace): UVRect {
      const row = table[blockId] ?? table[STONE];
      return row[faceIndex[face]];
    },
  };
}

// ---------------------------------------------------------------------------
// Colors + UI icons
// ---------------------------------------------------------------------------

/** Representative sRGB hex color per block id (particles, fallbacks). */
const BLOCK_COLORS: string[] = [
  "#000000", // 0 air
  "#2c2c31", // 1 bedrock
  "#8c8c92", // 2 stone
  "#7b5636", // 3 dirt
  "#57a03a", // 4 grass
  "#e0d49a", // 5 sand
  "#6b4a2a", // 6 log
  "#3a8632", // 7 leaves
  "#b58a4e", // 8 planks
  "#7d7d82", // 9 cobblestone
  "#55555c", // 10 coal_ore
  "#c49a72", // 11 iron_ore
  "#c4bcaa", // 12 stone_brick
  "#d6ceba", // 13 limestone
  "#3e4c66", // 14 slate
  "#f0c03e", // 15 gold
  "#3058c8", // 16 glass_blue
  "#c23440", // 17 glass_red
  "#e8b234", // 18 glass_gold
  "#8a4ac8", // 19 glass_violet
  "#2e9a60", // 20 glass_green
  "#e6ecfa", // 21 glass_white
];

export function getBlockColor(blockId: number): string {
  return BLOCK_COLORS[blockId] ?? "#8a8f98";
}

const iconCache = new Map<string, string>();

/**
 * Renders the block's side tile, scaled nearest-neighbor, with a subtle border
 * as a PNG data URL. Returns "" for unknown (or non-block) names.
 */
export function getBlockIconDataURL(blockName: string, size = 32): string {
  const px = Math.max(1, Math.round(size));
  const key = `${blockName}:${px}`;
  const cached = iconCache.get(key);
  if (cached !== undefined) return cached;

  const def = BLOCK_BY_NAME[blockName];
  if (!def || def.id === AIR) {
    iconCache.set(key, "");
    return "";
  }
  const mapping = BLOCK_TILES[def.id];
  const tile = mapping ? getTiles().get(mapping.side) : undefined;
  if (!tile) {
    iconCache.set(key, "");
    return "";
  }

  const canvas = document.createElement("canvas");
  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, px, px);
  ctx.drawImage(tile, 0, 0, TILE_SIZE, TILE_SIZE, 0, 0, px, px);
  // subtle border: dark outer edge + faint inner highlight
  const lw = Math.max(1, Math.round(px / 16));
  ctx.lineWidth = lw;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
  ctx.strokeRect(lw / 2, lw / 2, px - lw, px - lw);
  if (px - 2 * lw > 4) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
    ctx.strokeRect(lw + 0.5, lw + 0.5, px - 2 * lw - 1, px - 2 * lw - 1);
  }
  const url = canvas.toDataURL("image/png");
  iconCache.set(key, url);
  return url;
}
