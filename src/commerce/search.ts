import type { Db } from '../db/index.js';
import type { User } from './auth.js';
import { AppError } from './errors.js';
import { distanceKm, isOpen, travelMin } from './geo.js';
import { normalizeAllergens, safeLabel, strictest, violation, type Diet } from './rules.js';

export interface DishRow {
  id: string; restaurant_id: string; name: string; cuisine: string; veg: boolean; egg: boolean; jain: boolean;
  spice: number; allergens: string[]; price: number; prep_min: number; rating: number;
}
export interface RestaurantRow {
  id: string; name: string; city: string; cuisines: string[]; rating: number; lat: number; lng: number;
  opens: string | null; closes: string | null; is_open: boolean;
}

export interface SearchFilters {
  query?: string; restaurant?: string; cuisine?: string; veg?: boolean; max_price?: number; min_rating?: number; max_eta_min?: number;
  min_spice?: number; max_spice?: number; avoid_allergens?: string[]; diet?: Diet; include_closed?: boolean; limit?: number;
}

export const publicDish = (d: DishRow, travel: number) => ({
  dish_id: d.id,
  name: safeLabel(d.name),
  cuisine: safeLabel(d.cuisine),
  price: d.price,
  veg: d.veg,
  jain: d.jain,
  spice_level: d.spice,
  allergens: d.allergens.map(safeLabel),
  rating: d.rating,
  eta_min: d.prep_min + travel,
});

const restaurantCard = (r: RestaurantRow, user: User) => {
  const km = distanceKm(user.lat, user.lng, r.lat, r.lng);
  return {
    restaurant_id: r.id,
    name: safeLabel(r.name),
    cuisines: r.cuisines.map(safeLabel),
    rating: r.rating,
    distance_km: Math.round(km * 10) / 10,
    travel_min: travelMin(km),
    is_open: isOpen(r),
  };
};

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

/** Restaurants in the user's city with the dishes this user can safely eat that match the filters. */
export async function searchRestaurants(db: Db, user: User, f: SearchFilters) {
  const restaurants = await db.query<RestaurantRow>('SELECT * FROM restaurants WHERE city=$1', [user.city]);
  const dishes = await db.query<DishRow>(
    'SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1', [user.city]);
  const byRestaurant = Map.groupBy(dishes, (d) => d.restaurant_id);
  const diet = strictest(user.diet, f.diet ?? (f.veg ? 'veg' : undefined));
  const allergens = normalizeAllergens([...user.allergens, ...(f.avoid_allergens ?? [])]);
  const terms = words(f.query ?? '');
  const cuisine = f.cuisine?.toLowerCase();

  const results = [];
  for (const r of restaurants) {
    const card = restaurantCard(r, user);
    if (!f.include_closed && !card.is_open) continue;
    if (f.restaurant && r.name.toLowerCase() !== f.restaurant.trim().toLowerCase()) continue;
    if (f.min_rating !== undefined && r.rating < f.min_rating) continue;
    const matches = (byRestaurant.get(r.id) ?? []).filter((d) => {
      if (violation(d, diet, allergens)) return false;
      if (f.max_price !== undefined && d.price > f.max_price) return false;
      if (f.min_spice !== undefined && d.spice < f.min_spice) return false;
      if (f.max_spice !== undefined && d.spice > f.max_spice) return false;
      if (f.max_eta_min !== undefined && d.prep_min + card.travel_min > f.max_eta_min) return false;
      if (cuisine && !(d.cuisine ? [d.cuisine] : r.cuisines).some((c) => c.toLowerCase().includes(cuisine))) return false;
      const hay = `${d.name} ${d.cuisine}`.toLowerCase();
      // Dish words must match the dish: "Biryani Hub" must not turn a kathi roll into a "chicken biryani".
      return terms.every((t) => hay.includes(t)) || safeLabel(r.name).toLowerCase() === f.query!.trim().toLowerCase();
    });
    if (!matches.length) continue;
    matches.sort((a, b) => b.rating - a.rating || a.price - b.price);
    results.push({
      ...card,
      eta_min: Math.min(...matches.map((d) => d.prep_min)) + card.travel_min,
      matching_dish_count: matches.length,
      top_dishes: matches.slice(0, 4).map((d) => publicDish(d, card.travel_min)),
    });
  }
  results.sort((a, b) => b.top_dishes[0].rating + b.rating - (a.top_dishes[0].rating + a.rating) || a.eta_min - b.eta_min);
  return results.slice(0, f.limit ?? 8);
}

export async function getMenu(db: Db, user: User, restaurantId: string) {
  const [r] = await db.query<RestaurantRow>('SELECT * FROM restaurants WHERE id=$1 AND city=$2', [restaurantId, user.city]);
  if (!r) throw new AppError('NOT_FOUND', 'No such restaurant in your city', 404);
  const card = restaurantCard(r, user);
  const dishes = await db.query<DishRow>('SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY cuisine, price', [restaurantId]);
  const allowed = dishes.filter((d) => !violation(d, user.diet, user.allergens));
  return { restaurant: card, dishes: allowed.map((d) => publicDish(d, card.travel_min)), hidden_for_your_profile: dishes.length - allowed.length };
}
