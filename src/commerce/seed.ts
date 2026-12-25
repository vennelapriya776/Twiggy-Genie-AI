import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/index.js';
import { normalizeAllergens } from './rules.js';

type Row = Record<string, any>;
/** First present field among aliases, so small naming differences in a dataset still load. */
const pick = (row: Row, ...keys: string[]) => {
  for (const k of keys) if (row[k] !== undefined && row[k] !== null && row[k] !== '') return row[k];
  return undefined;
};
function need(row: Row, label: string, ...keys: string[]) {
  const v = pick(row, ...keys);
  if (v === undefined) throw new Error(`Seed error: missing ${label} (tried ${keys.join(', ')}) in ${JSON.stringify(row).slice(0, 200)}`);
  return v;
}
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,;|]/).map((s) => s.trim()).filter(Boolean) : [];
const bool = (v: unknown) => v === true || v === 1 || ['true', 'yes', '1', 'veg', 'y'].includes(String(v).toLowerCase());
const SPICE: Record<string, number> = { none: 0, mild: 1, low: 1, medium: 2, high: 3, hot: 3, spicy: 3, 'very hot': 4, extra: 4 };
/** The dataset has no cuisine on dishes (and restaurant cuisines don't match their menus), so it comes from the dish name. */
const DISH_CUISINE: [RegExp, string][] = [
  [/gulab|rasmalai|brownie|custard|chikki/i, 'Desserts'],
  [/dosa|idli|vada\b|medu|upma|lemon rice|chettinad/i, 'South Indian'],
  [/hakka|schezwan|manchurian|kung pao|chilli paneer|fried rice/i, 'Chinese'],
  [/biryani/i, 'Biryani'],
  [/vada pav|pav bhaji|pani puri|bhel|dabeli|kathi|sprouts chaat/i, 'Street Food'],
  [/salad|quinoa|millet|grilled chicken bowl/i, 'Healthy'],
  [/prawn|crab|fish/i, 'Seafood'],
  [/paneer|dal |jeera|chole|paratha|butter chicken|rogan|thali/i, 'North Indian'],
];
const cuisineOf = (name: string) => DISH_CUISINE.find(([re]) => re.test(name))?.[1] ?? '';

const MEAT = /chicken|mutton|lamb|fish|prawn|shrimp|crab|pork|beef|keema|meat|seafood/i;

export function toRestaurant(r: Row) {
  const loc = (pick(r, 'location') ?? {}) as Row;
  return {
    id: String(need(r, 'restaurant id', 'id', 'restaurant_id')),
    name: String(need(r, 'restaurant name', 'name')),
    city: String(pick(r, 'city') ?? loc.city ?? need(r, 'city', 'city')),
    cuisines: list(pick(r, 'cuisines', 'cuisine')),
    description: String(pick(r, 'description') ?? ''),
    rating: Number(pick(r, 'rating') ?? 0),
    lat: Number(pick(r, 'lat', 'latitude') ?? loc.lat ?? need(loc, 'latitude', 'latitude')),
    lng: Number(pick(r, 'lng', 'lon', 'longitude') ?? loc.lng ?? loc.lon ?? need(loc, 'longitude', 'longitude')),
    opens: pick(r, 'opens', 'open_time') ?? String(pick(r, 'open_hours') ?? '').split('-')[0] ?? null,
    closes: pick(r, 'closes', 'close_time') ?? String(pick(r, 'open_hours') ?? '').split('-')[1] ?? null,
    is_open: bool(pick(r, 'is_open', 'open') ?? true),
  };
}

export function toDish(d: Row) {
  const name = String(need(d, 'dish name', 'name'));
  const vegRaw = need(d, 'veg flag', 'veg_type', 'veg', 'is_veg', 'diet', 'type');
  const veg = bool(vegRaw);
  // Fish dishes in the dataset list no allergen, so add it from the name. This only ever makes rules stricter.
  const allergens = normalizeAllergens([...list(pick(d, 'allergens') ?? []), ...(/\bfish\b/i.test(name) ? ['fish'] : [])]);
  const egg = bool(pick(d, 'egg', 'contains_egg') ?? false) || /egg/i.test(String(vegRaw)) ||
    (!veg && /\b(egg|omelette|anda)\b/i.test(name) && !MEAT.test(name));
  const spice = pick(d, 'spice_level', 'spice') ?? 0;
  return {
    id: String(need(d, 'dish id', 'id', 'dish_id')),
    restaurant_id: String(need(d, 'restaurant id', 'restaurant_id', 'restaurantId')),
    name,
    cuisine: String(pick(d, 'cuisine') ?? cuisineOf(name)),
    veg,
    egg,
    jain: bool(pick(d, 'jain', 'jain_friendly', 'is_jain') ?? false),
    spice: Number.isFinite(Number(spice)) ? Number(spice) : (SPICE[String(spice).toLowerCase()] ?? 2),
    allergens,
    price: Math.round(Number(need(d, 'price', 'price', 'price_inr'))),
    prep_min: Math.round(Number(pick(d, 'prep_minutes', 'prep_time_min', 'prep_min', 'prep_time', 'prep_time_minutes') ?? 20)),
    rating: Number(pick(d, 'rating') ?? 0),
  };
}

function readJson(dir: string, name: string): Row[] {
  const path = join(dir, name);
  if (!existsSync(path)) throw new Error(`Seed file not found: ${path}. Put the dataset in ${dir}/ (restaurants.json and dishes.json).`);
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(json) ? json : (Object.values(json).find(Array.isArray) as Row[]);
}

export async function seed(db: Db, dir: string) {
  const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM restaurants');
  if (n > 0) return;
  const restaurants = readJson(dir, 'restaurants.json').map(toRestaurant);
  const dishes = readJson(dir, 'dishes.json').map(toDish);
  await insert(db, 'restaurants', restaurants);
  await insert(db, 'dishes', dishes);
}

async function insert(db: Db, table: string, rows: Row[]) {
  const cols = Object.keys(rows[0]);
  await db.tx(async (q) => {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const params: unknown[] = [];
      const values = chunk
        .map((row) => `(${cols.map((c) => `$${params.push(Array.isArray(row[c]) ? JSON.stringify(row[c]) : row[c])}`).join(',')})`)
        .join(',');
      await q.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${values}`, params);
    }
  });
}
