export interface RecipeDef {
  name: string;
  inputs: Record<string, number>;
  output: { item: string; count: number };
}

export const RECIPES: Record<string, RecipeDef> = {
  planks: { name: "planks", inputs: { log: 1 }, output: { item: "planks", count: 4 } },
  stick: { name: "stick", inputs: { planks: 2 }, output: { item: "stick", count: 4 } },
  wood_pickaxe: {
    name: "wood_pickaxe",
    inputs: { planks: 3, stick: 2 },
    output: { item: "wood_pickaxe", count: 1 },
  },
  stone_pickaxe: {
    name: "stone_pickaxe",
    inputs: { cobblestone: 3, stick: 2 },
    output: { item: "stone_pickaxe", count: 1 },
  },
};

export const RECIPE_NAMES = Object.keys(RECIPES);

export function describeRecipe(r: RecipeDef): string {
  const ins = Object.entries(r.inputs)
    .map(([k, v]) => `${k} x${v}`)
    .join(" + ");
  return `${r.name}: ${ins} -> ${r.output.item} x${r.output.count}`;
}
