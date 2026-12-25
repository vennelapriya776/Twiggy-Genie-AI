import type { CartView } from '../commerce/cart.js';
import { NUM, numberOf, parseConstraints } from './parse.js';
import type { Ctx } from './types.js';

const STOP = new Set(('a an the i im me my we us some something anything order get want need would like please pls can you bring send add also and or with for from of to in on at is are am be that this it its ' +
  'arrives arrive arriving delivered delivery minutes minute mins min under below less than within upto up max budget rs inr rupees no not without avoid skip allergic allergy free vegetarian veg nonveg non jain eggetarian pure ' +
  'spicy spice spicier mild hot food dish meal eat eating hungry lunch dinner breakfast snack tonight today now quick fast soon good best nice tasty top rated cheap cheaper one two three four five six seven eight nine ten ek teen char chaar plate plates ' +
  'mujhe kuch chahiye khana teekha tikha andar se kam tak mein nahi nahin mat bina aur ka ki ke do de dena mangwao mangao karo kar hai hoon hun main bhai yaar just any me more another give find show suggest recommend what whats serving onion garlic ' +
  'surprise koi bhi mangta mangti too well extra could hey hello bit little really very feel feeling craving mood have grab deliver one two thing make actually light office whatever they recommends dessert sweet usual same again last time anyone people').split(' '));

/** "no peanuts", "dairy-free", "egg nahi" are limits, not dish search terms. */
const NEGATED = /\b(?:no|without|avoid|skip|bina|allergic to|allergy to)\s+\w+(?:\s*(?:,|and|or|aur)\s*(?:peanuts?|nuts?|dairy|milk|gluten|soy|eggs?|fish|shellfish|sesame|mustard))*|\b(?:peanuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|fish|shellfish|sesame|mustard|mungfali)(?:[- ]free\b|\s+allerg(?:y|ic)|\s+(?:nahi|nahin|mat)\b)/g;

const tokens = (s: string) => s.toLowerCase().replace(NEGATED, ' ').replace(/₹\s*\d+/g, ' ')
  .split(/[^a-z]+/)
  .filter((w) => w.length > 2 && !STOP.has(w))
  .map((w) => (w.length > 4 && w.endsWith('s') && w !== 'sprouts' ? w.slice(0, -1) : w))
  .filter((w) => !STOP.has(w));

const CUISINES = ['north indian', 'south indian', 'chinese', 'italian', 'mughlai', 'punjabi', 'bengali', 'gujarati', 'rajasthani', 'mexican', 'thai', 'continental', 'street food', 'desserts', 'biryani', 'fast food', 'beverages', 'japanese', 'mediterranean', 'american', 'healthy', 'bakery', 'kerala', 'hyderabadi', 'maharashtrian', 'andhra', 'chettinad'];

const mealNow = () => {
  const h = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false,
  }).format(new Date()));
  if (h >= 6 && h < 11) return 'breakfast (idli, dosa or poha?)';
  if (h >= 11 && h < 16) return 'lunch (biryani, a thali or a bowl?)';
  if (h >= 16 && h < 19) return 'a snack (chaat, momos or a sandwich?)';
  return 'dinner (curry and bread, noodles or pizza?)';
};

const cartNow = async (ctx: Ctx) => (await ctx.call<CartView>('view_cart')).data;

function target(cart: CartView, ctx: Ctx, text: string) {
  const words = tokens(text);
  // Prefer a full phrase match. A one-word substring match can select the wrong line.
  const normalized = text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const exact = cart.items.find((i) =>
    i.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim() === normalized);
  if (exact) return exact;
  const matches = cart.items.filter((i) => {
    const nameWords = tokens(i.name);
    return words.length > 0 && words.every((w) => nameWords.includes(w));
  });
  if (matches.length === 1) return matches[0];
  const last = cart.items.find((i) => i.dish_id === ctx.session.lastDishId);
  if (last) return last;
  if (cart.items.length === 1) return cart.items[0];
  // Ambiguous references must not silently edit an arbitrary cart line.
  return undefined;
}

const fail = (ctx: Ctx, data: any) => ctx.say(data?.message ?? 'That did not work.');

async function setQuantity(ctx: Ctx, dishId: string, quantity: number) {
  const r = await ctx.call('add_to_cart', { dish_id: dishId, quantity, mode: 'set' });
  if (!r.ok) return fail(ctx, r.data);
  ctx.cartChanged();
}

/** Best-effort restoration; a backend batch transaction is needed for a guarantee. */
async function restoreCart(ctx: Ctx, snapshot: CartView) {
  const current = await cartNow(ctx);
  for (const item of current.items) {
    const removed = await ctx.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
    if (!removed.ok) return false;
  }
  for (let index = 0; index < snapshot.items.length; index++) {
    const item = snapshot.items[index];
    const restored = await ctx.call('add_to_cart', {
      dish_id: item.dish_id,
      quantity: item.quantity,
      mode: 'set',
      replace_cart: index === 0,
    });
    if (!restored.ok) return false;
  }
  return true;
}

/** Replace the cart with a known set of lines, restoring the previous snapshot on failure. */
async function replaceContents(ctx: Ctx, lines: Array<{ dish_id: string; quantity: number }>) {
  const snapshot = await cartNow(ctx);
  for (const item of snapshot.items) {
    const removed = await ctx.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
    if (!removed.ok) {
      const restored = await restoreCart(ctx, snapshot);
      return { ok: false, restored, data: removed.data };
    }
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const added = await ctx.call('add_to_cart', {
      dish_id: line.dish_id,
      quantity: line.quantity,
      mode: 'set',
      replace_cart: index === 0,
    });
    if (!added.ok) {
      const restored = await restoreCart(ctx, snapshot);
      return { ok: false, restored, data: added.data };
    }
  }
  return { ok: true, restored: true, data: undefined };
}

async function swap(ctx: Ctx, t: string, what: string) {
  const cart = await cartNow(ctx);
  if (!cart.items.length) return ctx.say('Your cart is empty, so there is nothing to swap yet. What would you like?');
  const old = target(cart, ctx, what || t);
  if (!old) return ctx.say('Which item in your cart would you like me to swap?');
  if (!cart.restaurant) return ctx.say('I could not identify the restaurant for this cart. Please try again.');

  const menu = (await ctx.call('get_menu', { restaurant_id: cart.restaurant.restaurant_id })).data;
  const after = t.split(/\b(?:for|with)\b/)[1] ?? '';
  const wanted = tokens(after);
  const cheaper = /\b(cheaper|sasta)\b/.test(t);
  const options = (menu.dishes as any[])
    .filter((d) => d.dish_id !== old.dish_id && !cart.items.some((i) => i.dish_id === d.dish_id))
    .filter((d) => !/less spicy|milder|not so spicy|kam (teekha|tikha|spicy)/.test(t) || d.spice_level < old.spice_level)
    .filter((d) => !/spicier|more spicy/.test(t) || d.spice_level > old.spice_level)
    .filter((d) => !cheaper || d.price < old.price)
    .filter((d) => wanted.length > 0 || d.veg === old.veg)
    // Every requested word must match; avoid matching a dish on one incidental word.
    .filter((d) => !wanted.length || wanted.every((w) => tokens(d.name).includes(w)))
    .sort((a, b) => Math.abs(a.price - old.price) - Math.abs(b.price - old.price) || b.rating - a.rating);

  if (!options.length) return ctx.say(`I couldn't find a suitable swap for ${old.name} on this menu, so your cart is unchanged.`);
  for (const pick of options.slice(0, 5)) {
    const added = await ctx.call('add_to_cart', {
      dish_id: pick.dish_id, quantity: old.quantity, mode: 'set', replace_dish_id: old.dish_id,
    });
    if (added.ok) {
      ctx.session.lastDishId = pick.dish_id;
      ctx.say(`Swapped ${old.name} for ${pick.name} (spice ${pick.spice_level}, ₹${pick.price}). `);
      return ctx.cartChanged();
    }
  }
  ctx.say(`None of the alternatives fit your limits, so I kept ${old.name}.`);
}

async function usual(ctx: Ctx, t: string) {
  const { data } = await ctx.call('order_history', { limit: 20 });
  const from = t.match(/\bfrom\s+(.+?)(?:[?.!]+)?$/)?.[1]?.replace(/'s\b/g, '').trim();
  const past = (data.orders as any[]).filter((o) =>
    o.status !== 'CANCELLED' && (!from || o.restaurant.toLowerCase().replace(/'/g, '').includes(from.toLowerCase().replace(/'/g, ''))));
  if (!past.length) return ctx.say(`I don't have a past order${from ? ` from ${from}` : ''} yet. What would you like?`);

  const key = (o: any) => `${o.restaurant_id}:${o.items.map((i: any) => `${i.dish_id}x${i.quantity}`).sort().join()}`;
  // Avoid Map.groupBy so this also type-checks with ES2022 TypeScript libs.
  const groups = new Map<string, any[]>();
  for (const order of past) {
    const groupKey = key(order);
    const group = groups.get(groupKey);
    if (group) group.push(order);
    else groups.set(groupKey, [order]);
  }
  const best = [...groups.values()].sort((a, b) => b.length - a.length)[0][0];
  const result = await replaceContents(ctx, best.items.map((i: any) => ({ dish_id: i.dish_id, quantity: i.quantity })));
  if (!result.ok) {
    ctx.say(result.restored
      ? `I couldn't restore your usual order: ${result.data?.message ?? 'one item was unavailable'}. Your previous cart was kept.`
      : 'I could not complete the reorder or fully restore the previous cart. Please check your cart before continuing.');
    return ctx.cartChanged();
  }
  ctx.session.lastDishId = best.items[best.items.length - 1]?.dish_id;
  ctx.say(`Here is your usual from ${best.restaurant}. `);
  return ctx.cartChanged();
}

/** "dal and jeera rice": find a single restaurant serving every requested dish. */
async function addSeveral(ctx: Ctx, parts: string[], filters: Record<string, unknown>) {
  const results: any[][] = [];
  for (const query of parts) {
    const response = await ctx.call('search_restaurants', { ...filters, query, limit: 20 });
    if (!response.ok) return fail(ctx, response.data);
    results.push(response.data.restaurants ?? []);
  }
  const shared = results[0]?.find((r) =>
    results.every((list) => list.some((x) => x.restaurant_id === r.restaurant_id)));
  if (!shared) {
    return ctx.say(`I couldn't find one restaurant with ${parts.join(' and ')} within your diet, allergies and limits. I haven't changed your cart.`);
  }

  // Select a matching dish for every phrase, not simply the first top_dishes entry.
  const selected: any[] = [];
  for (let index = 0; index < parts.length; index++) {
    const restaurantResult = results[index].find((r) => r.restaurant_id === shared.restaurant_id);
    const wanted = tokens(parts[index]);
    const dish = (restaurantResult.top_dishes ?? []).find((d: any) =>
      wanted.length === 0 || wanted.every((w) => tokens(d.name).includes(w)));
    if (!dish) {
      return ctx.say(`I found ${shared.name}, but couldn't verify every requested dish on its returned menu. Your cart is unchanged.`);
    }
    selected.push(dish);
  }

  const result = await replaceContents(ctx, selected.map((d) => ({ dish_id: d.dish_id, quantity: 1 })));
  if (!result.ok) {
    ctx.say(result.restored
      ? `I couldn't add the complete set: ${result.data?.message ?? 'one item was unavailable'}. Your previous cart was restored.`
      : 'The multi-item update failed and I could not fully restore the previous cart. Please check your cart before continuing.');
    return ctx.cartChanged();
  }
  ctx.session.lastDishId = selected[selected.length - 1]?.dish_id;
  ctx.say(`Added ${parts.join(' and ')} from ${shared.name}. `);
  return ctx.cartChanged();
}

/** Explain why a search found no result, without leaving temporary limits changed. */
async function explainNothing(ctx: Ctx, filters: Record<string, unknown>, wanted: string, restaurant?: string, stayAt?: string) {
  const search = async (a: Record<string, unknown>) => {
    const response = await ctx.call('search_restaurants', a);
    if (!response.ok) return [];
    return (response.data.restaurants ?? []) as any[];
  };
  if (restaurant && !(await search({ restaurant, limit: 1 })).length) {
    const first = restaurant.split(' ')[0].toLowerCase();
    const similar = (await search({ limit: 20 })).map((r) => r.name as string)
      .filter((n) => n.toLowerCase().startsWith(first)).slice(0, 3);
    return `I can't find an open restaurant called "${restaurant}" that delivers to you. ${similar.length ? `Did you mean ${similar.join(' or ')}?` : 'Which restaurant did you mean?'}`;
  }

  const previous = ctx.session.limits;
  let near: any[] = [];
  try {
    // Lift only monetary/time caps for the explanatory search. Diet and allergies stay active.
    ctx.session.limits = { ...previous, max_total: undefined, max_eta_min: undefined };
    near = await search({
      ...filters,
      query: wanted === 'a dish' || wanted === filters.cuisine ? undefined : wanted,
      max_price: undefined,
      max_eta_min: undefined,
      limit: 20,
    });
  } finally {
    ctx.session.limits = previous;
  }
  const closest = near.flatMap((r) => (r.top_dishes ?? []).map((d: any) => ({ ...d, at: r.name })))
    .sort((a, b) => a.price - b.price)[0];
  const where = stayAt ? ` at ${stayAt}` : restaurant ? ` at ${restaurant}` : '';
  return `I couldn't find ${wanted}${where} that fits your diet, allergies and limits. ` +
    (closest
      ? `The closest is ${closest.name} from ${closest.at} at ₹${closest.price}, about ${closest.eta_min} min, which may be outside your limits. `
      : 'No matching option was returned for your profile right now. ') +
    "I haven't changed your cart. Want to try something else?";
}

async function findAndAdd(ctx: Ctx, t: string) {
  const { session } = ctx;
  const addMore = /^(add|also|and)\b|\b(as well|too|bhi)\b/.test(t);
  const cuisine = /\b(desserts?|sweets?|meetha)\b/.test(t)
    ? 'desserts'
    : CUISINES.find((c) => c !== 'biryani' && t.includes(c));

  // Capture a restaurant phrase without requiring a trailing number.
  const restaurant = t.match(/\bfrom\s+(.+?)(?=\s+(?:under|below|within|for\s+\d+|with|and|,|$)|[,.!?]|$)/)?.[1]?.trim();
  const terms = tokens([cuisine, restaurant].reduce((s: string, x) => (x ? s.replace(x, ' ') : s), t));
  const spicy = /\b(spicy|teekha|tikha|fiery)\b/.test(t) && !/less spicy|not spicy|no spice/.test(t);
  const mild = /\b(mild|less spicy|not spicy|no spice|kam teekha)\b/.test(t);
  const veg = /\bveg\b/.test(t) && !/non[- ]?veg/.test(t);
  const hasDetail = Boolean(terms.length || cuisine || restaurant || session.limits.diet || spicy || mild ||
    session.limits.max_total || /\b(anything|surprise|koi bhi)\b/.test(t));
  if (!hasDetail && !session.askedClarification) {
    session.askedClarification = true;
    return ctx.say(`Happy to help. What are you in the mood for, maybe ${mealNow()} A budget helps too.`);
  }

  const quantity = numberOf(t.match(new RegExp(`\\b${NUM}\\s+(?!min|minutes|people|rs|rupees)(?=[a-z])`))?.[1] ?? '') ??
    numberOf(t.match(new RegExp(`\\bfor ${NUM}\\b(?!\\s*(?:min|rs|rupees))`))?.[1] ?? '') ??
    (t.match(/\bdo plate\b/) ? 2 : 1);
  const cart = await cartNow(ctx);
  const filters: Record<string, unknown> = {
    cuisine,
    restaurant,
    veg: veg || undefined,
    min_spice: spicy ? 3 : undefined,
    max_spice: mild ? 2 : undefined,
    max_price: session.limits.max_total ? Math.floor(session.limits.max_total / quantity) : undefined,
    max_eta_min: session.limits.max_eta_min,
    limit: 20,
  };

  const parts = (cuisine ? t.replace(cuisine, ' ') : t).replace(NEGATED, ' ')
    .split(/\band\b|\baur\b|,|\+/).map((p) => tokens(p).join(' ')).filter(Boolean);
  if (!addMore && parts.length > 1 && parts.length <= 4) return addSeveral(ctx, parts, filters);

  const response = await ctx.call('search_restaurants', { ...filters, query: terms.join(' ') || undefined });
  if (!response.ok) return fail(ctx, response.data);
  let restaurants: any[] = response.data.restaurants ?? [];
  if (addMore && cart.restaurant) restaurants = restaurants.filter((r) => r.restaurant_id === cart.restaurant!.restaurant_id);
  if (!restaurants.length) {
    return ctx.say(await explainNothing(ctx, filters, terms.join(' ') || cuisine || 'a dish', restaurant, addMore ? cart.restaurant?.name : undefined));
  }

  const options = restaurants.flatMap((r) => (r.top_dishes ?? []).map((d: any) => ({ r, d })));
  if (spicy) options.sort((a, b) => b.d.spice_level - a.d.spice_level || b.d.rating - a.d.rating);
  if (!terms.length && cuisine !== 'desserts') {
    const main = (o: { d: any }) => Number(o.d.cuisine !== 'Desserts' && o.d.price >= 120);
    options.sort((a, b) => main(b) - main(a));
  }

  for (const { r, d } of options.slice(0, 6)) {
    const res = await ctx.call('add_to_cart', {
      dish_id: d.dish_id,
      quantity,
      replace_cart: !addMore,
      mode: addMore ? 'add' : 'set',
    });
    if (!res.ok) continue;
    session.lastDishId = d.dish_id;
    ctx.say(`I picked ${d.name} from ${r.name} (rated ${d.rating}, spice ${d.spice_level}, about ${d.eta_min} min). `);
    return ctx.cartChanged();
  }
  ctx.say('I found options, but none could be added within your limits. Your cart is unchanged.');
}

export async function rulesPlanner(ctx: Ctx, message: string) {
  const t = message.toLowerCase().replace(/’/g, "'").trim();

  if (/\b(usual|same as (last|before)|last order again|reorder|phir se wahi)\b/.test(t)) {
    return usual(ctx, t);
  }
  if (/\b(show|view|what'?s in).{0,10}cart\b|^cart$/.test(t)) {
    const cart = await cartNow(ctx);
    return cart.items.length ? ctx.cartChanged() : ctx.say('Your cart is empty.');
  }
  if (/\b(empty|clear)\b.*\bcart\b|\bstart over\b/.test(t)) {
    const cart = await cartNow(ctx);
    for (const item of cart.items) {
      const removed = await ctx.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
      if (!removed.ok) {
        fail(ctx, removed.data);
        return ctx.cartChanged();
      }
    }
    ctx.session.limits = {
      avoid_allergens: ctx.session.limits.avoid_allergens,
      diet: ctx.session.limits.diet,
    };
    return ctx.say('Cart cleared.');
  }

  const sw = t.match(/\b(?:swap|replace|change|switch)\b\s*(?:the |my )?(.*?)(?:\b(?:for|with)\b|$)/);
  if (sw) return swap(ctx, t, sw[1]);
  if (/\b(cheaper|milder|less spicy|spicier|more spicy|sasta)\b/.test(t) && (await cartNow(ctx)).items.length) {
    return swap(ctx, t, '');
  }

  const makeIt = t.match(new RegExp(`\\b(?:make (?:it|that|them)|quantity|i want)\\s+${NUM}\\b\\s*(?:of (?:them|those|it))?(?=\\s*(?:$|[,.!]|and\\b|but\\b))`)) ??
    t.match(new RegExp(`^${NUM} kar (?:do|dena)$`));
  const oneMore = /\b(one more|another one|ek aur)\b/.test(t);
  const remove = t.match(/\b(?:remove|delete|drop|hata(?: do)?)\b\s*(?:the )?(.*)/);
  if (makeIt || oneMore || remove) {
    const cart = await cartNow(ctx);
    if (!cart.items.length) return ctx.say('Your cart is empty. What would you like to order?');
    const item = target(cart, ctx, remove?.[1] ?? t);
    if (!item) return ctx.say('Which cart item do you mean? Please mention its name.');
    const quantity = remove ? 0 : oneMore ? item.quantity + 1 : numberOf(makeIt![1]);
    if (quantity === undefined || quantity < 0) return ctx.say('Please provide a valid quantity.');
    return setQuantity(ctx, item.dish_id, quantity);
  }

  // A message that only adds limits applies to the existing cart; actual
  // enforcement is still performed by the commerce tools at preview/order time.
  const constraints = parseConstraints(message);
  if ((constraints.avoid_allergens.length || constraints.diet || constraints.max_total) &&
      !tokens(t).length && !/\b(order|get|want|something|kuch)\b/.test(t)) {
    const cart = await cartNow(ctx);
    if (cart.items.length) return ctx.cartChanged();
  }
  return findAndAdd(ctx, t);
}
