
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { Db, Queryable } from '../db/index.js';
import type { User } from './auth.js';
import { AppError } from './errors.js';
import { distanceKm, isOpen, travelMin } from './geo.js';
import {
  normalizeAllergens,
  safeLabel,
  strictest,
  violation,
  type Diet,
} from './rules.js';
import type { DishRow, RestaurantRow } from './search.js';

export interface CartOptions {
  /** 'add' increases quantity; 'set' replaces quantity. */
  mode?: 'add' | 'set';

  /** Start a new cart when switching restaurants. */
  replace_cart?: boolean;

  /** Atomically replace this existing dish with the new dish. */
  replace_dish_id?: string;

  /** Additional allergens to avoid for this cart. */
  avoid_allergens?: string[];

  /** Additional diet restriction for this cart. */
  diet?: Diet;

  /** Maximum total allowed for this request. */
  max_total?: number;
}

interface CartRow {
  restaurant_id: string | null;
  extra_allergens: string[];
  extra_diet: Diet | null;
  max_total: number | null;
}

async function load(q: Queryable, user: User) {
  await q.query(
    'INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [user.id],
  );

  const [cart] = await q.query<CartRow>(
    'SELECT * FROM carts WHERE user_id=$1 FOR UPDATE',
    [user.id],
  );

  const items = await q.query<DishRow & { quantity: number }>(
    `SELECT d.*, c.quantity
     FROM cart_items c
     JOIN dishes d ON d.id=c.dish_id
     WHERE c.user_id=$1
     ORDER BY d.name, d.id`,
    [user.id],
  );

  const [restaurant] = cart.restaurant_id
    ? await q.query<RestaurantRow>(
        'SELECT * FROM restaurants WHERE id=$1',
        [cart.restaurant_id],
      )
    : [];

  return { cart, items, restaurant };
}

function view(
  user: User,
  { cart, items, restaurant }: Awaited<ReturnType<typeof load>>,
) {
  const travel = restaurant
    ? travelMin(
        distanceKm(user.lat, user.lng, restaurant.lat, restaurant.lng),
      )
    : 0;

  const total = items.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0,
  );

  return {
    restaurant: restaurant
      ? {
          restaurant_id: restaurant.id,
          name: safeLabel(restaurant.name),
          is_open: isOpen(restaurant),
        }
      : null,

    items: items.map((item) => ({
      dish_id: item.id,
      name: safeLabel(item.name),
      quantity: item.quantity,
      price: item.price,
      line_total: item.price * item.quantity,
      spice_level: item.spice,
      veg: item.veg,
      allergens: item.allergens.map(safeLabel),
    })),

    total,
    eta_min: items.length
      ? Math.max(...items.map((item) => item.prep_min)) + travel
      : 0,

    budget: user.budget,
    over_budget: total > user.budget,
    request_max_total: cart.max_total,
  };
}

export type CartView = ReturnType<typeof view>;

export const viewCart = (db: Db, user: User) =>
  db.tx(async (q) => view(user, await load(q, user)));

async function reset(q: Queryable, userId: string) {
  await q.query(
    'DELETE FROM cart_items WHERE user_id=$1',
    [userId],
  );

  await q.query(
    `UPDATE carts
     SET restaurant_id=NULL,
         extra_allergens='[]',
         extra_diet=NULL,
         max_total=NULL
     WHERE user_id=$1`,
    [userId],
  );
}

export const clearCart = (db: Db, user: User) =>
  db.tx(async (q) => {
    await load(q, user);
    await reset(q, user.id);
    return view(user, await load(q, user));
  });

/**
 * Adds a dish, changes its quantity, or atomically replaces another dish.
 *
 * When replace_dish_id is supplied:
 * - The old dish is retained until all validation succeeds.
 * - The new dish is checked against diet, allergens and budget.
 * - The old dish is deleted and the new dish inserted in one transaction.
 * - If validation fails, the transaction makes no cart changes.
 */
export async function addToCart(
  db: Db,
  user: User,
  dishId: string,
  quantity: number,
  opts: CartOptions = {},
) {
  const mode = opts.mode ?? 'add';

  if (
    !Number.isInteger(quantity) ||
    quantity < 0 ||
    quantity > 50
  ) {
    throw new AppError(
      'BAD_QUANTITY',
      'Quantity must be between 0 and 50',
    );
  }

  return db.tx(async (q) => {
    const state = await load(q, user);

    const [dish] = await q.query<DishRow>(
      'SELECT * FROM dishes WHERE id=$1',
      [dishId],
    );

    if (!dish) {
      throw new AppError('NOT_FOUND', 'No such dish', 404);
    }

    const [restaurant] = await q.query<RestaurantRow>(
      'SELECT * FROM restaurants WHERE id=$1',
      [dish.restaurant_id],
    );

    if (!restaurant) {
      throw new AppError(
        'NOT_FOUND',
        'Restaurant for this dish was not found',
        404,
      );
    }

    const current =
      state.items.find((item) => item.id === dishId)?.quantity ?? 0;

    const next = mode === 'set'
      ? quantity
      : current + quantity;

    const replaced = opts.replace_dish_id
      ? state.items.find(
          (item) => item.id === opts.replace_dish_id,
        )
      : undefined;

    if (opts.replace_dish_id && !replaced) {
      throw new AppError(
        'NOT_FOUND',
        'The item being replaced is no longer in the cart',
        409,
      );
    }

    if (opts.replace_dish_id === dishId) {
      throw new AppError(
        'BAD_REPLACEMENT',
        'The replacement dish must be different from the existing dish',
        400,
      );
    }

    // Quantity zero removes a dish. Do not allow it to be used
    // as a replacement operation.
    if (next === 0) {
      if (opts.replace_dish_id) {
        throw new AppError(
          'BAD_REPLACEMENT',
          'A replacement must have a quantity greater than zero',
          400,
        );
      }

      await q.query(
        'DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2',
        [user.id, dishId],
      );

      const updated = await load(q, user);

      if (!updated.items.length) {
        await q.query(
          'UPDATE carts SET restaurant_id=NULL WHERE user_id=$1',
          [user.id],
        );
      }

      return view(user, await load(q, user));
    }

    if (next > 50) {
      throw new AppError(
        'BAD_QUANTITY',
        'At most 50 of one dish',
      );
    }

    if (restaurant.city !== user.city) {
      throw new AppError(
        'OUT_OF_AREA',
        'That restaurant does not deliver to you',
      );
    }

    if (!isOpen(restaurant)) {
      throw new AppError(
        'RESTAURANT_CLOSED',
        `${safeLabel(restaurant.name)} is closed right now`,
        409,
      );
    }

    const switching =
      Boolean(
        state.cart.restaurant_id &&
        state.cart.restaurant_id !== restaurant.id &&
        state.items.length,
      );

    if (switching && !opts.replace_cart) {
      throw new AppError(
        'DIFFERENT_RESTAURANT',
        `Your cart has items from ${safeLabel(
          state.restaurant!.name,
        )}. Send replace_cart=true to start a new cart.`,
        409,
      );
    }

    const allergens = normalizeAllergens([
      ...state.cart.extra_allergens,
      ...(opts.avoid_allergens ?? []),
    ]);

    const diet = strictest(
      strictest(user.diet, state.cart.extra_diet),
      opts.diet,
    );

    const allAllergens = [
      ...user.allergens,
      ...allergens,
    ];

    // Validate the new dish before touching the old cart item.
    const bad = violation(dish, diet, allAllergens);

    if (bad) {
      throw new AppError(
        'UNSAFE_DISH',
        `${bad}. It was not added.`,
        422,
      );
    }

    // Exclude the replaced item when calculating the new total.
    // The old item is still in the database at this point.
    const kept = switching
      ? []
      : state.items.filter(
          (item) =>
            item.id !== dishId &&
            item.id !== opts.replace_dish_id,
        );

    for (const item of kept) {
      const why = violation(item, diet, allAllergens);

      if (why) {
        throw new AppError(
          'UNSAFE_CART',
          `${why}. Remove it first.`,
          422,
        );
      }
    }

    const maxTotal =
      opts.max_total ?? state.cart.max_total;

    const total = kept.reduce(
      (sum, item) => sum + item.price * item.quantity,
      dish.price * next,
    );

    if (maxTotal !== null && total > maxTotal) {
      throw new AppError(
        'OVER_REQUEST_BUDGET',
        `That would make the cart ₹${total}, above your limit of ₹${maxTotal}. Nothing was changed; give me a new limit if that is fine.`,
        422,
      );
    }

    // All checks have passed. Mutations now happen inside the same
    // database transaction, so a failure rolls back the whole change.
    if (switching) {
      await reset(q, user.id);
    } else if (replaced) {
      await q.query(
        'DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2',
        [user.id, replaced.id],
      );
    }

    await q.query(
      `UPDATE carts
       SET restaurant_id=$2,
           extra_allergens=$3,
           extra_diet=$4,
           max_total=$5
       WHERE user_id=$1`,
      [
        user.id,
        restaurant.id,
        JSON.stringify(allergens),
        diet === user.diet ? null : diet,
        maxTotal,
      ],
    );

    await q.query(
      `INSERT INTO cart_items (user_id, dish_id, quantity)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, dish_id)
       DO UPDATE SET quantity=$3`,
      [user.id, dishId, next],
    );

    return view(user, await load(q, user));
  });
}

/** Everything that must be unchanged between preview and order. */
function fingerprint(
  user: User,
  state: Awaited<ReturnType<typeof load>>,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        state.cart.restaurant_id,
        state.items.map((item) => [
          item.id,
          item.quantity,
          item.price,
        ]),
        user.address,
        user.lat,
        user.lng,
        user.diet,
        user.allergens,
        state.cart.extra_allergens,
        state.cart.extra_diet,
      ]),
    )
    .digest('hex');
}

/** Re-check every rule at preview and again at order time. */
function assertOrderable(
  user: User,
  state: Awaited<ReturnType<typeof load>>,
) {
  if (!state.items.length || !state.restaurant) {
    throw new AppError(
      'EMPTY_CART',
      'Your cart is empty',
      409,
    );
  }

  if (!isOpen(state.restaurant)) {
    throw new AppError(
      'RESTAURANT_CLOSED',
      `${safeLabel(state.restaurant.name)} is closed right now`,
      409,
    );
  }

  if (state.restaurant.city !== user.city) {
    throw new AppError(
      'OUT_OF_AREA',
      'That restaurant does not deliver to you',
      409,
    );
  }

  const diet = strictest(
    user.diet,
    state.cart.extra_diet,
  );

  const allergens = [
    ...user.allergens,
    ...state.cart.extra_allergens,
  ];

  for (const item of state.items) {
    const why = violation(item, diet, allergens);

    if (why) {
      throw new AppError(
        'UNSAFE_CART',
        `${why}. Remove it first.`,
        422,
      );
    }
  }
}

export async function previewOrder(
  db: Db,
  user: User,
) {
  return db.tx(async (q) => {
    const state = await load(q, user);

    assertOrderable(user, state);

    const cart = view(user, state);
    const id = `cnf_${randomUUID()}`;

    const expires = new Date(
      Date.now() +
      config.confirmationTtlSeconds * 1000,
    );

    await q.query(
      `INSERT INTO confirmations
       (id, user_id, cart_hash, total, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        user.id,
        fingerprint(user, state),
        cart.total,
        expires.toISOString(),
      ],
    );

    const warnings: string[] = [];

    const high =
      cart.total > config.highValueThreshold;

    if (high) {
      warnings.push(
        `This order is above ₹${config.highValueThreshold}. Ask the user to confirm the amount, then send confirm_high_value=true.`,
      );
    }

    if (cart.over_budget) {
      warnings.push(
        `This is above the default budget of ₹${user.budget}. Tell the user, then send confirm_over_budget=true if they agree.`,
      );
    }

    return {
      confirmation_id: id,
      expires_at: expires.toISOString(),
      cart,
      delivery_address: user.address,
      requires_high_value_confirmation: high,
      requires_over_budget_confirmation: cart.over_budget,
      warnings,
    };
  });
}

export async function placeOrder(
  db: Db,
  user: User,
  confirmationId: string,
  ack: {
    confirm_high_value?: boolean;
    confirm_over_budget?: boolean;
  } = {},
) {
  return db.tx(async (q) => {
    const state = await load(q, user);

    const [confirmation] = await q.query<{
      cart_hash: string;
      expires_at: string;
      used_at: string | null;
    }>(
      `SELECT *
       FROM confirmations
       WHERE id=$1 AND user_id=$2
       FOR UPDATE`,
      [confirmationId, user.id],
    );

    if (!confirmation) {
      throw new AppError(
        'INVALID_CONFIRMATION',
        'Unknown confirmation id. Call preview_order first.',
        409,
      );
    }

    if (confirmation.used_at) {
      throw new AppError(
        'CONFIRMATION_USED',
        'That confirmation was already used.',
        409,
      );
    }

    if (
      new Date(confirmation.expires_at).getTime() <
      Date.now()
    ) {
      throw new AppError(
        'CONFIRMATION_EXPIRED',
        'Confirmation expired. Preview again.',
        409,
      );
    }

    assertOrderable(user, state);

    if (
      confirmation.cart_hash !==
      fingerprint(user, state)
    ) {
      throw new AppError(
        'CART_CHANGED',
        'The cart or profile changed since the preview. Preview again.',
        409,
      );
    }

    const cart = view(user, state);

    // Require a separate explicit acknowledgement above ₹2,000.
    if (
      cart.total > config.highValueThreshold &&
      !ack.confirm_high_value
    ) {
      throw new AppError(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        `₹${cart.total} is above ₹${config.highValueThreshold}. Ask the user again, then send confirm_high_value=true.`,
        409,
      );
    }

    if (
      cart.over_budget &&
      !ack.confirm_over_budget
    ) {
      throw new AppError(
        'OVER_BUDGET_CONFIRMATION_REQUIRED',
        `₹${cart.total} is above the budget of ₹${user.budget}. Ask the user, then send confirm_over_budget=true.`,
        409,
      );
    }

    await q.query(
      'UPDATE confirmations SET used_at=now() WHERE id=$1',
      [confirmationId],
    );

    const orderId =
      `ord_${randomUUID().slice(0, 8)}${Date.now().toString(36)}`;

    await q.query(
      `INSERT INTO orders
       (id, user_id, restaurant_id, items, total, status, eta_min, confirmation_id)
       VALUES ($1, $2, $3, $4, $5, 'PLACED', $6, $7)`,
      [
        orderId,
        user.id,
        state.cart.restaurant_id,
        JSON.stringify(cart.items),
        cart.total,
        cart.eta_min,
        confirmationId,
      ],
    );

    await reset(q, user.id);

    return {
      order_id: orderId,
      status: 'PLACED',
      total: cart.total,
      eta_min: cart.eta_min,
      restaurant: cart.restaurant!.name,
      items: cart.items,
    };
  });
}
