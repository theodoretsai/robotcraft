import type { Inventory } from "./types.ts";

export const AIR = 0;
export const BEDROCK = 1;
export const STONE = 2;
export const DIRT = 3;
export const GRASS = 4;
export const SAND = 5;
export const LOG = 6;
export const LEAVES = 7;
export const PLANKS = 8;
export const COBBLESTONE = 9;
export const COAL_ORE = 10;
export const IRON_ORE = 11;

export const BLOCK_COUNT = 12;

export interface Drop {
  item: string;
  count: number;
}

export interface BlockDef {
  id: number;
  name: string;
  /** Single-letter code used in the observation text. */
  letter: string;
  solid: boolean;
  /** Minimum tool tier required to break. Infinity = unbreakable. */
  minTier: number;
  drops: Drop[];
  /** Seconds to break with bare hands at tier 0 (before pickaxe speed multipliers). */
  breakTime: number;
  /** Whether pickaxe speed multipliers apply (stone-like blocks). */
  pickaxeBoost: boolean;
  /** Whether the item can be placed as a block. */
  placeable: boolean;
}

export const BLOCKS: BlockDef[] = [
  { id: AIR, name: "air", letter: ".", solid: false, minTier: 0, drops: [], breakTime: 0, pickaxeBoost: false, placeable: false },
  { id: BEDROCK, name: "bedrock", letter: "B", solid: true, minTier: Infinity, drops: [], breakTime: Infinity, pickaxeBoost: false, placeable: false },
  { id: STONE, name: "stone", letter: "S", solid: true, minTier: 1, drops: [{ item: "cobblestone", count: 1 }], breakTime: 3.0, pickaxeBoost: true, placeable: true },
  { id: DIRT, name: "dirt", letter: "D", solid: true, minTier: 0, drops: [{ item: "dirt", count: 1 }], breakTime: 0.75, pickaxeBoost: false, placeable: true },
  { id: GRASS, name: "grass", letter: "G", solid: true, minTier: 0, drops: [{ item: "dirt", count: 1 }], breakTime: 0.75, pickaxeBoost: false, placeable: true },
  { id: SAND, name: "sand", letter: "N", solid: true, minTier: 0, drops: [{ item: "sand", count: 1 }], breakTime: 0.75, pickaxeBoost: false, placeable: true },
  { id: LOG, name: "log", letter: "L", solid: true, minTier: 0, drops: [{ item: "log", count: 1 }], breakTime: 1.5, pickaxeBoost: false, placeable: true },
  { id: LEAVES, name: "leaves", letter: "V", solid: true, minTier: 0, drops: [], breakTime: 0.2, pickaxeBoost: false, placeable: true },
  { id: PLANKS, name: "planks", letter: "P", solid: true, minTier: 0, drops: [{ item: "planks", count: 1 }], breakTime: 1.5, pickaxeBoost: false, placeable: true },
  { id: COBBLESTONE, name: "cobblestone", letter: "C", solid: true, minTier: 0, drops: [{ item: "cobblestone", count: 1 }], breakTime: 3.0, pickaxeBoost: true, placeable: true },
  { id: COAL_ORE, name: "coal_ore", letter: "O", solid: true, minTier: 1, drops: [{ item: "coal", count: 1 }], breakTime: 3.0, pickaxeBoost: true, placeable: true },
  { id: IRON_ORE, name: "iron_ore", letter: "I", solid: true, minTier: 2, drops: [{ item: "iron_ore", count: 1 }], breakTime: 3.0, pickaxeBoost: true, placeable: true },
];

export const BLOCK_BY_ID: BlockDef[] = BLOCKS;

export const BLOCK_BY_NAME: Record<string, BlockDef> = Object.fromEntries(
  BLOCKS.map((b) => [b.name, b]),
);

export interface ItemDef {
  name: string;
  /** Tool tier this item provides when held in inventory (0 = none). */
  tier: number;
  /** Block id if this item is a placeable block. */
  blockId?: number;
}

export const ITEMS: Record<string, ItemDef> = {
  stick: { name: "stick", tier: 0 },
  coal: { name: "coal", tier: 0 },
  wood_pickaxe: { name: "wood_pickaxe", tier: 1 },
  stone_pickaxe: { name: "stone_pickaxe", tier: 2 },
  ...Object.fromEntries(
    BLOCKS.filter((b) => b.placeable).map((b) => [b.name, { name: b.name, tier: 0, blockId: b.id }]),
  ),
};

export function isKnownItem(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(ITEMS, name);
}

export function isPlaceableItem(name: string): boolean {
  const def = BLOCK_BY_NAME[name];
  return !!def && def.placeable;
}

/** Highest pickaxe tier available in an inventory (0 = bare hands). */
export function toolTier(inv: Inventory): number {
  let tier = 0;
  for (const [item, count] of Object.entries(inv)) {
    if (count <= 0) continue;
    const def = ITEMS[item];
    if (def && def.tier > tier) tier = def.tier;
  }
  return tier;
}

export function toolNameForTier(tier: number): string {
  if (tier >= 2) return "stone_pickaxe";
  if (tier >= 1) return "wood_pickaxe";
  return "bare hands";
}

export function toolTierLabel(tier: number): string {
  if (tier >= 2) return "2 (stone_pickaxe)";
  if (tier >= 1) return "1 (wood_pickaxe)";
  return "0 (bare hands)";
}

/**
 * Seconds the actor needs to break this block, or null if it cannot be broken
 * with the given inventory (tier too low or unbreakable).
 */
export function breakDuration(block: BlockDef, inv: Inventory): number | null {
  if (!block.solid || !Number.isFinite(block.minTier)) return null;
  const tier = toolTier(inv);
  if (tier < block.minTier) return null;
  if (!block.pickaxeBoost) return block.breakTime;
  const mult = tier >= 2 ? 4 : tier >= 1 ? 2 : 1;
  return block.breakTime / mult;
}

export function inventoryAdd(inv: Inventory, item: string, count: number): void {
  inv[item] = (inv[item] ?? 0) + count;
  if (inv[item] <= 0) delete inv[item];
}

/** Compute the tool tier requirement message used by tool results and UI hints. */
export function tierRequirementText(block: BlockDef): string {
  if (!Number.isFinite(block.minTier)) return "unbreakable";
  if (block.minTier >= 2) return "needs a stone pickaxe (tier 2)";
  if (block.minTier >= 1) return "needs a wood pickaxe (tier 1)";
  return "";
}
