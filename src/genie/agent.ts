import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { User } from '../commerce/auth.js';
import type { CartView } from '../commerce/cart.js';
import { strictest } from '../commerce/rules.js';
import { config } from '../config.js';
import { llmPlanner } from './llm-planner.js';
import { isNo, isYes, parseConstraints } from './parse.js';
import { rulesPlanner } from './rules-planner.js';
import type { AgentEvent, Ctx, Session, TurnMetrics } from './types.js';

export const newSession = (): Session => ({ history: [], limits: { avoid_allergens: [] }, askedClarification: false });

export function formatPreview(p: any): string {
  const lines = p.cart.items.map((i: any) => `• ${i.quantity} × ${i.name}: ₹${i.line_total}`);
  const notes: string[] = [];
  if (p.cart.over_budget) notes.push(`⚠️ This is above your usual budget of ₹${p.cart.budget}.`);
  if (p.requires_high_value_confirmation) notes.push(`⚠️ This is above ₹${config.highValueThreshold}, so I'll ask you twice.`);
  return `\nCart from ${p.cart.restaurant.name}:\n${lines.join('\n')}\nTotal ₹${p.cart.total}, arriving in about ${p.cart.eta_min} min to ${p.delivery_address}.\n${notes.join('\n')}${notes.length ? '\n' : ''}Reply "yes" to order.`;
}

/** One chat turn. Consent, previews and safety limits are handled here, in code, for either planner. */
export async function runTurn(opts: {
  mcpUrl: string; token: string; user: User; session: Session; message: string; emit: (e: AgentEvent) => void;
}): Promise<{ reply: string; metrics: TurnMetrics }> {
  const { user, session, message, emit } = opts;
  const started = Date.now();
  const metrics: TurnMetrics = { toolCalls: 0, promptTokens: 0, completionTokens: 0, planner: config.llm.apiKey ? 'llm' : 'rules', ms: 0 };
  let reply = '';
  let dirty = false;
  const say = (delta: string) => { reply += delta; emit({ type: 'text', delta }); };

  const client = new Client({ name: 'genie', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(opts.mcpUrl), { requestInit: { headers: { authorization: `Bearer ${opts.token}` } } }));

  const raw = async (name: string, args: Record<string, unknown> = {}) => {
    const t0 = Date.now();
    const res: any = await client.callTool({ name, arguments: args });
    let data: any = res.structuredContent;
    if (!data) {
      const text = res.content?.[0]?.text ?? '';
      try { data = JSON.parse(text); } catch { data = { error: 'BAD_INPUT', message: text }; }
    }
    metrics.toolCalls++;
    const ok = !res.isError;
    const summary = !ok ? data.message
      : data.restaurants ? `${data.restaurants.length} restaurants` : data.dishes ? `${data.dishes.length} dishes`
      : data.order_id ? `${data.order_id} ${data.status}` : data.confirmation_id ? `total ₹${data.cart.total}`
      : data.orders ? `${data.orders.length} past orders` : data.items ? `${data.items.length} lines, ₹${data.total}` : 'ok';
    emit({ type: 'tool', name, args, ok, summary, ms: Date.now() - t0 });
    return { ok, data };
  };

  /** Adds the conversation's limits to tool arguments so no planner can drop them. */
  const call: Ctx['call'] = async (name, args = {}) => {
    const l = session.limits;
    const a: Record<string, unknown> = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null));
    if (name === 'search_restaurants' || name === 'add_to_cart') {
      if (l.avoid_allergens.length) a.avoid_allergens = [...new Set([...((a.avoid_allergens as string[]) ?? []), ...l.avoid_allergens])];
      if (l.diet) a.diet = strictest(l.diet, a.diet as any);
    }
    if (l.max_total && name === 'add_to_cart') a.max_total = l.max_total;
    if (l.max_total && name === 'search_restaurants') a.max_price = Math.min(l.max_total, (a.max_price as number) ?? Infinity);
    if (l.max_eta_min && name === 'search_restaurants') a.max_eta_min = Math.min(l.max_eta_min, (a.max_eta_min as number) ?? Infinity);
    const result = await raw(name, a);
    if (name === 'add_to_cart' && result.ok) dirty = true;
    return result as any;
  };
  const ctx: Ctx = { session, call, say, cartChanged: () => { dirty = true; } };

  const preview = async () => {
    session.pending = undefined;
    const p = await raw('preview_order');
    if (!p.ok) return say(`\n${p.data.message}`);
    session.pending = { confirmationId: p.data.confirmation_id, total: p.data.cart.total, high: p.data.requires_high_value_confirmation, over: p.data.requires_over_budget_confirmation, reconfirmed: false };
    const eta = session.limits.max_eta_min;
    if (eta && p.data.cart.eta_min > eta) say(`\nHeads up: this takes about ${p.data.cart.eta_min} min, longer than the ${eta} you asked for.`);
    say(formatPreview(p.data));
  };

  /** Drops anything already in the cart that a newly stated limit rules out. */
  const enforceOnCart = async () => {
    const cart: CartView = (await raw('view_cart')).data;
    let remaining = cart.items.length;
    for (const i of cart.items) {
      const r = await call<any>('add_to_cart', { dish_id: i.dish_id, quantity: i.quantity, mode: 'set' });
      if (!r.ok && r.data.error === 'UNSAFE_DISH') {
        await raw('add_to_cart', { dish_id: i.dish_id, quantity: 0, mode: 'set' });
        remaining--;
        say(`I removed ${i.name}: ${r.data.message.replace(' It was not added.', '')} `);
        dirty = true;
      }
    }
    if (dirty && !remaining) dirty = false;
  };

  try {
    const stated = parseConstraints(message);
    const consent = isYes(message);
    if (session.pending && consent) {
      const p = session.pending;
      if (p.high && !p.reconfirmed) {
        p.reconfirmed = true;
        say(`Just to be sure: this order is ₹${p.total}, which is above ₹${config.highValueThreshold}. Reply "yes" once more to place it.`);
      } else {
        const r = await raw('place_order', { confirmation_id: p.confirmationId, confirm_high_value: p.high, confirm_over_budget: p.over });
        session.pending = undefined;
        if (r.ok) {
          say(`Order placed: ${r.data.order_id} from ${r.data.restaurant}, ₹${r.data.total}, about ${r.data.eta_min} min. I'll post updates here.`);
          session.limits = { avoid_allergens: session.limits.avoid_allergens, diet: session.limits.diet };
          session.askedClarification = false;
        } else {
          say(r.data.message);
          if (['CONFIRMATION_EXPIRED', 'CART_CHANGED'].includes(r.data.error)) await preview();
        }
      }
    } else if (session.pending && isNo(message)) {
      session.pending = undefined;
      say("Okay, I haven't ordered anything. Your cart is saved, so tell me what to change.");
    } else if (consent) {
      say('There is nothing waiting for a yes. Tell me what you would like to eat.');
    } else if (/\bcancel\b.*\border\b|^cancel( it)?$/i.test(message.trim())) {
      const last = await raw('track_order');
      if (!last.ok) say("You don't have an order to cancel.");
      else {
        const r = await raw('cancel_order', { order_id: last.data.order_id });
        say(r.ok ? `Cancelled order ${r.data.order_id}.` : r.data.message);
      }
    } else if (/\b(track|where('| i)?s|status of|kahan)\b.*\b(order|food|khana)\b|^track\b/i.test(message)) {
      const r = await raw('track_order');
      say(r.ok ? `Order ${r.data.order_id} from ${r.data.restaurant} is ${r.data.status.replaceAll('_', ' ').toLowerCase()}.` : "You don't have any orders yet.");
    } else {
      session.pending = undefined; // any other message voids the earlier preview
      const l = session.limits;
      const tightened = stated.avoid_allergens.length > 0 || stated.diet !== undefined;
      session.limits = {
        avoid_allergens: [...new Set([...l.avoid_allergens, ...stated.avoid_allergens])],
        diet: stated.diet ? strictest(stated.diet, l.diet) : l.diet,
        max_total: stated.max_total ?? l.max_total,
        max_eta_min: stated.max_eta_min ?? l.max_eta_min,
      };
      if (tightened) await enforceOnCart();
      const checkoutIntent = /\b(checkout|proceed to checkout|proceed to order|prepare (?:my )?(?:cart|order)|place (?:the )?order|ready to order|order now)\b/i.test(message);
      if (checkoutIntent) {
        await preview();
      } else if (config.llm.apiKey) {
        const { tools } = await client.listTools();
        const profile = `User profile: city ${user.city}, diet ${user.diet}, allergens ${user.allergens.join(', ') || 'none'}, default budget ₹${user.budget}.`;
        try {
          await llmPlanner(ctx, message, tools as any, profile, metrics);

        } catch (e) {
          console.error('LLM planner failed, using rules:', (e as Error).message);
          metrics.planner = 'rules';
          await rulesPlanner(ctx, message);
        }
      } else await rulesPlanner(ctx, message);
      if (dirty) {
        const cart: CartView = (await raw('view_cart')).data;
        if (cart.items.length) await preview();
        else say(' Your cart is now empty.');
      } // If the planner only suggested an alternative or asked a question, keep the existing cart and do not re-preview it.
    }
    emit({ type: 'cart', cart: (await raw('view_cart')).data });
    metrics.toolCalls--; // the panel refresh above is UI, not agent work
  } finally {
    await client.close();
  }
  session.history.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
  session.history = session.history.slice(-20);
  metrics.ms = Date.now() - started;
  emit({ type: 'done', metrics });
  return { reply, metrics };
}
