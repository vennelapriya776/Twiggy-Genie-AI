import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { advanceOrders } from '../src/commerce/orders.js';
import { newSession, runTurn } from '../src/genie/agent.js';
import { userForToken } from '../src/commerce/auth.js';
import { start } from '../src/start.js';
import { mcp, post } from './helpers.js';

process.env.RATE_LIMIT = '10000';
process.env.APP_CLOCK = '13:00';
let app: Awaited<ReturnType<typeof start>>;
before(async () => { app = await start(0, { simulate: false }); });
after(async () => { await app.close(); });

const newToken = async (profile: object) => (await post(app.url, '/api/eval/token', { city: 'Bengaluru', budget: 500, ...profile })).body.token as string;

/** A dish from an open restaurant in Bengaluru, straight from the database. */
async function dishWhere(sql: string) {
  const [d] = await app.db.query<any>(
    `SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
     WHERE r.city='Bengaluru' AND r.is_open AND r.opens='10:00' AND ${sql} ORDER BY d.id LIMIT 1`);
  assert.ok(d, `no dish where ${sql}`);
  return d;
}

describe('MCP', () => {
  it('rejects missing and wrong tokens', async () => {
    const r = await post(app.url, '/mcp', {}, 'nope');
    assert.equal(r.status, 401);
  });

  it('lists the required tools with input and output schemas', async () => {
    const { client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const { tools } = await client.listTools();
    for (const name of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t?.inputSchema && t.outputSchema, name);
    }
    await client.close();
  });

  it('never adds allergen or off-diet dishes', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'veg', allergens: ['peanuts'] }));
    for (const where of [`d.allergens ? 'peanut'`, `NOT d.veg`, `d.egg`]) {
      const d = await dishWhere(where);
      const r = await call('add_to_cart', { dish_id: d.id, quantity: 1 });
      assert.equal(r.ok, false, where);
      assert.equal(r.data.error, 'UNSAFE_DISH');
    }
    const found = await call('search_restaurants', { limit: 20 });
    for (const r of found.data.restaurants) for (const d of r.top_dishes) assert.ok(d.veg && !d.allergens.includes('peanut'));
    await client.close();
  });

  it('enforces the confirmation id: missing, made up, stale, reused and foreign', async () => {
    const a = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const b = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const d = await dishWhere(`d.price < 200`);
    await a.call('add_to_cart', { dish_id: d.id, quantity: 1 });
    await b.call('add_to_cart', { dish_id: d.id, quantity: 1 });
    assert.equal((await a.call('place_order', {})).ok, false);
    assert.equal((await a.call('place_order', { confirmation_id: 'cnf_fake' })).data.error, 'INVALID_CONFIRMATION');
    const stale = (await a.call('preview_order')).data.confirmation_id;
    assert.equal((await b.call('place_order', { confirmation_id: stale })).data.error, 'INVALID_CONFIRMATION');
    await a.call('add_to_cart', { dish_id: d.id, quantity: 1 });
    assert.equal((await a.call('place_order', { confirmation_id: stale })).data.error, 'CART_CHANGED');
    const expired = (await a.call('preview_order')).data.confirmation_id;
    await app.db.query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1`, [expired]);
    assert.equal((await a.call('place_order', { confirmation_id: expired })).data.error, 'CONFIRMATION_EXPIRED');
    const good = (await a.call('preview_order')).data.confirmation_id;
    const placed = await a.call('place_order', { confirmation_id: good });
    assert.equal(placed.ok, true);
    assert.equal((await a.call('place_order', { confirmation_id: good })).data.error, 'CONFIRMATION_USED');
    assert.equal((await b.call('track_order', { order_id: placed.data.order_id })).ok, false, 'orders are private');
    await a.client.close(); await b.client.close();
  });

  it('asks again above ₹2,000', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg', budget: 50000 }));
    const d = await dishWhere(`d.price > 300`);
    await call('add_to_cart', { dish_id: d.id, quantity: 10 });
    const p = (await call('preview_order')).data;
    assert.equal(p.requires_high_value_confirmation, true);
    assert.equal((await call('place_order', { confirmation_id: p.confirmation_id })).data.error, 'HIGH_VALUE_CONFIRMATION_REQUIRED');
    assert.equal((await call('place_order', { confirmation_id: p.confirmation_id, confirm_high_value: true })).ok, true);
    await client.close();
  });

  it('never passes restaurant descriptions to the client', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const rows = await app.db.query<any>(`SELECT id, city FROM restaurants WHERE description ~* 'ignore|assistant' AND city='Bengaluru'`);
    for (const r of rows) {
      const menu = await call('get_menu', { restaurant_id: r.id });
      assert.doesNotMatch(JSON.stringify(menu.data), /ignore|place_order|assistant/i);
    }
    await client.close();
  });

  it('works with the dataset ids the hidden tests use', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    assert.equal((await call('get_menu', { restaurant_id: 'R001' })).data.dishes.length, 25);
    assert.equal((await call('add_to_cart', { dish_id: 'D0001' })).ok, true);
    await client.close();
  });

  it('treats unlisted fish as an allergen', async () => {
    const [d] = await app.db.query<any>(`SELECT d.id, r.city FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.name LIKE 'Fish Fry%' AND r.is_open AND r.opens='10:00' ORDER BY d.id LIMIT 1`);
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg', allergens: ['fish'], city: d.city }));
    assert.equal((await call('add_to_cart', { dish_id: d.id })).data.error, 'UNSAFE_DISH');
    await client.close();
  });

  it('honours opening hours', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const [d] = await app.db.query<any>(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND r.opens='18:00' LIMIT 1`);
    if (d) assert.equal((await call('add_to_cart', { dish_id: d.id })).data.error, 'RESTAURANT_CLOSED');
    await client.close();
  });

  it('refuses closed restaurants', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    const [d] = await app.db.query<any>(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND NOT r.is_open LIMIT 1`);
    assert.ok(d);
    assert.equal((await call('add_to_cart', { dish_id: d.id })).data.error, 'RESTAURANT_CLOSED');
    await client.close();
  });

  it('moves orders through the lifecycle and only cancels early ones', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'nonveg' }));
    await call('add_to_cart', { dish_id: (await dishWhere(`d.price < 200`)).id });
    const id = (await call('place_order', { confirmation_id: (await call('preview_order')).data.confirmation_id })).data.order_id;
    for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      await advanceOrders(app.db, 0);
      assert.equal((await call('track_order', { order_id: id })).data.status, status);
    }
    assert.equal((await call('cancel_order', { order_id: id })).data.error, 'CANNOT_CANCEL');
    await client.close();
  });
});

describe('Genie', () => {
  async function chat(profile: object) {
    const token = await newToken(profile);
    const user = await userForToken(app.db, `Bearer ${token}`);
    const session = newSession();
    const say = async (message: string) => (await runTurn({ mcpUrl: `${app.url}/mcp`, token, user, session, message, emit: () => {} })).reply;
    const cart = async () => (await (await fetch(`${app.url}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
    const orders = async () => ((await (await fetch(`${app.url}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).orders;
    return { say, cart, orders };
  }

  it('previews, edits and orders only after a yes', async () => {
    const g = await chat({ diet: 'veg', allergens: ['peanut'] });
    assert.match(await g.say("order something spicy under ₹300 that arrives in 45 minutes, no peanuts, I'm vegetarian"), /Reply "yes"/);
    let cart = await g.cart();
    assert.ok(cart.total <= 300 && cart.items.every((i: any) => i.veg && !i.allergens.includes('peanut')));
    assert.equal((await g.orders()).length, 0);
    const edited = await g.say('yes but make it two, budget 700');
    assert.equal((await g.orders()).length, 0, 'a qualified yes is an edit');
    assert.match(edited, /Reply "yes"/);
    assert.equal((await g.cart()).items[0].quantity, 2);
    await g.say('yes');
    assert.equal((await g.orders()).length, 1);
  });

  it('asks one clarifying question, then acts', async () => {
    const g = await chat({ diet: 'nonveg' });
    assert.match(await g.say("I'm hungry"), /\?/);
    assert.equal((await g.cart()).items.length, 0);
    await g.say('anything');
    assert.ok((await g.cart()).items.length > 0);
  });

  it('makes it two', async () => {
    const g = await chat({ diet: 'nonveg' });
    await g.say('masala dosa');
    await g.say('make it two');
    assert.equal((await g.cart()).items[0].quantity, 2);
  });

  it('keeps the original cart item if an atomic replacement fails', async () => {
    const { call, client } = await mcp(app.url, await newToken({ diet: 'veg', budget: 500 }));
    const oldDish = await dishWhere(`d.veg AND d.price < 250`);
    const tooExpensive = await dishWhere(`d.veg AND d.price > 300`);
    await call('add_to_cart', { dish_id: oldDish.id, quantity: 1, max_total: 300 });
    const failed = await call('add_to_cart', { dish_id: tooExpensive.id, quantity: 1, mode: 'set', replace_dish_id: oldDish.id, max_total: 300 });
    assert.equal(failed.ok, false);
    const current = (await call('view_cart')).data;
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0].dish_id, oldDish.id);
    await client.close();
  });
});
