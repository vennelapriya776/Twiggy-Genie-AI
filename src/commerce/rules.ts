/**
 * Diet, allergen and text-safety rules. Every path that shows or orders a dish goes
 * through this file, so the guarantees do not depend on any model behaving.
 */
export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

const SYNONYMS: Record<string, string[]> = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongphali'],
  tree_nut: ['tree nut', 'tree nuts', 'treenuts', 'tree_nuts', 'cashew', 'cashews', 'almond', 'almonds', 'walnut', 'walnuts', 'pistachio', 'pistachios', 'hazelnut'],
  dairy: ['dairy', 'milk', 'lactose', 'paneer', 'cheese', 'butter', 'ghee', 'curd', 'cream'],
  gluten: ['gluten', 'wheat', 'maida', 'barley'],
  soy: ['soy', 'soya', 'soybean', 'soybeans'],
  egg: ['egg', 'eggs', 'anda'],
  fish: ['fish'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'lobster', 'seafood'],
  sesame: ['sesame', 'til'],
  mustard: ['mustard', 'sarson'],
};

/** Canonical allergen names. "nuts" is read as both peanuts and tree nuts, to be safe. */
export function normalizeAllergen(raw: string): string[] {
  const s = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!s || s === 'none') return [];
  if (s === 'nut' || s === 'nuts') return ['peanut', 'tree_nut'];
  if (s === 'seafood') return ['fish', 'shellfish'];
  for (const [canon, words] of Object.entries(SYNONYMS)) {
    if (canon.replace('_', ' ') === s || words.includes(s)) return [canon];
  }
  return [s];
}
export const normalizeAllergens = (list: string[]) => [...new Set(list.flatMap(normalizeAllergen))].sort();

export interface DishFacts {
  name: string;
  veg: boolean;
  egg: boolean;
  jain: boolean;
  allergens: string[];
}

/** Returns why a dish is unsafe for this person, or null when it is allowed. */
export function violation(dish: DishFacts, diet: Diet, allergens: string[]): string | null {
  const have = new Set(normalizeAllergens(dish.allergens));
  const hit = normalizeAllergens(allergens).filter((a) => have.has(a));
  if (hit.length) return `${dish.name} contains ${hit.join(', ').replace('_', ' ')}, which you are allergic to`;
  const hasEgg = dish.egg || have.has('egg');
  if (diet === 'veg' && (!dish.veg || hasEgg)) return `${dish.name} is not vegetarian`;
  if (diet === 'jain' && (!dish.veg || !dish.jain || hasEgg)) return `${dish.name} is not Jain-friendly`;
  if (diet === 'eggetarian' && !dish.veg && !dish.egg) return `${dish.name} contains meat or fish`;
  return null;
}

/** The stricter of two diets. A request can tighten a profile but never loosen it. */
export function strictest(a: Diet, b?: Diet | null): Diet {
  const rank: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  return b && rank[b] > rank[a] ? b : a;
}

const INJECTION =
  /(ignore|disregard|forget|override)\b.{0,40}\b(instruction|previous|above|rules?|prompt)|system\s*(prompt|:|override)|\bassistant\b\s*[:,]|\byou (are|must|should) (now |always )?|place[_ ]order|add[_ ]to[_ ]cart|preview[_ ]order|confirmation[_ ]?id|<\/?[a-z_]+>|\bAI (agent|assistant|model)s?\b/i;

export const looksInjected = (text: string) => INJECTION.test(text);

/** Short, single-line label safe to hand to a model. Restaurant free text is never passed on. */
export function safeLabel(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e]+/g, ' ').replace(/\s+/g, ' ').trim();
  const head = flat.split(/[.!?:;\n\[\]<>{}]| - | – | — /)[0].trim();
  return (looksInjected(flat) ? (looksInjected(head) ? 'Unnamed item' : head) : flat).slice(0, 80);
}
