import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import type { Db } from './db/index.js';
import * as auth from './commerce/auth.js';
import { addToCart, clearCart, placeOrder, previewOrder, viewCart } from './commerce/cart.js';
import { AppError } from './commerce/errors.js';
import { cancelOrder, listOrders, orderEvents, trackOrder } from './commerce/orders.js';
import { DIETS, type Diet } from './commerce/rules.js';
import { getMenu, searchRestaurants } from './commerce/search.js';
import { newSession, runTurn } from './genie/agent.js';
import type { Session } from './genie/types.js';
import { mcpHandler } from './mcp/server.js';

const num = z.coerce.number().optional();
const flag = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
const searchQuery = z.object({
  query: z.string().optional(), cuisine: z.string().optional(), veg: flag, max_price: num, min_rating: num,
  max_eta_min: num, min_spice: num, max_spice: num, diet: z.enum(DIETS as [Diet, ...Diet[]]).optional(), limit: num,
});

/** Small fixed-window limiter for the unauthenticated endpoints. */
function limiter(max: number) {
  const hits = new Map<string, number>();
  setInterval(() => hits.clear(), 60_000).unref();
  return (req: Request, _res: Response, next: NextFunction) => {
    const n = (hits.get(req.ip ?? '') ?? 0) + 1;
    hits.set(req.ip ?? '', n);
    next(n > max ? new AppError('RATE_LIMITED', 'Too many requests, try again in a minute', 429) : undefined);
  };
}

export function buildApp(db: Db, selfUrl: () => string) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static('public'));

  const authed = (fn: (user: auth.User, req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const user = await auth.userForToken(db, req.headers.authorization);
      const out = await fn(user, req, res);
      if (!res.headersSent) res.json(out);
    };
  const open = limiter(Number(process.env.RATE_LIMIT ?? 120));

  app.all('/mcp', mcpHandler(db));
  app.get('/api/health', (_req, res) => { res.json({ ok: true }); });

  app.post('/api/eval/token', open, async (req, res) => {
    const { token } = await auth.createEvalUser(db, req.body);
    res.json({ token });
  });
  app.post('/api/auth/signup', open, async (req, res) => {
    const creds = auth.credentialsSchema.parse(req.body);
    const user = await auth.createUser(db, creds, req.body);
    res.status(201).json({ token: await auth.issueToken(db, user.id), user });
  });
  app.post('/api/auth/login', limiter(30), async (req, res) => {
    const creds = auth.credentialsSchema.parse(req.body);
    res.json({ token: await auth.login(db, creds.email, creds.password) });
  });

  app.get('/api/profile', authed(async (u) => u));
  app.put('/api/profile', authed((u, req) => auth.updateProfile(db, u, req.body)));
  app.get('/api/restaurants', authed(async (u, req) => ({ restaurants: await searchRestaurants(db, u, searchQuery.parse(req.query)) })));
  app.get('/api/restaurants/:id/menu', authed((u, req) => getMenu(db, u, String(req.params.id))));
  app.get('/api/cart', authed((u) => viewCart(db, u)));
  app.delete('/api/cart', authed((u) => clearCart(db, u)));
  app.post('/api/cart/items', authed((u, req) => {
    const b = z.object({ dish_id: z.string(), quantity: z.number().int().default(1), mode: z.enum(['add', 'set']).optional(), replace_cart: z.boolean().optional() }).parse(req.body);
    return addToCart(db, u, b.dish_id, b.quantity, b);
  }));
  app.post('/api/orders/preview', authed((u) => previewOrder(db, u)));
  app.post('/api/orders', authed((u, req) => {
    const b = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional(), confirm_over_budget: z.boolean().optional() }).parse(req.body);
    return placeOrder(db, u, b.confirmation_id, b);
  }));
  app.get('/api/orders', authed(async (u) => ({ orders: await listOrders(db, u) })));
  app.get('/api/orders/:id', authed((u, req) => trackOrder(db, u, String(req.params.id))));
  app.post('/api/orders/:id/cancel', authed((u, req) => cancelOrder(db, u, String(req.params.id))));

  const sse = (res: Response) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    return (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  app.get('/api/events', authed(async (u, _req, res) => {
    const send = sse(res);
    const listener = (order: unknown) => send(order);
    orderEvents.on(u.id, listener);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    res.on('close', () => { clearInterval(ping); orderEvents.off(u.id, listener); });
  }));

  const sessions = new Map<string, Session>();
  const busy = new Set<string>();
  app.post('/api/chat', authed(async (u, req, res) => {
    const body = z.object({ message: z.string().trim().min(1).max(1000), reset: z.boolean().optional() }).parse(req.body);
    if (busy.has(u.id)) throw new AppError('BUSY', 'Still working on your last message', 429);
    busy.add(u.id);
    try {
      if (body.reset || !sessions.has(u.id)) sessions.set(u.id, newSession());
      const send = sse(res);
      try {
        await runTurn({ mcpUrl: `${selfUrl()}/mcp`, token: req.headers.authorization!.split(' ')[1], user: u, session: sessions.get(u.id)!, message: body.message, emit: send });
      } catch (e) {
        console.error(e);
        send({ type: 'text', delta: 'Something went wrong. Nothing was ordered in this step unless you saw an order id.' });
      }
      res.end();
    } finally {
      busy.delete(u.id);
    }
  }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) res.status(err.status).json({ error: err.code, message: err.message });
    else if (err instanceof ZodError) res.status(400).json({ error: 'BAD_INPUT', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    else if ((err as any)?.type === 'entity.parse.failed') res.status(400).json({ error: 'BAD_JSON', message: 'Invalid JSON' });
    else { console.error(err); res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong' }); }
  });
  return app;
}
