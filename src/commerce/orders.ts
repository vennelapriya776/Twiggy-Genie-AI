import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import type { Db } from '../db/index.js';
import type { User } from './auth.js';
import { AppError } from './errors.js';
import { safeLabel } from './rules.js';

export const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(0);

interface OrderRow { id: string; user_id: string; restaurant_id: string; restaurant: string; items: any[]; total: number; status: string; eta_min: number; created_at: Date }

const shape = (o: OrderRow) => ({
  order_id: o.id, status: o.status, restaurant_id: o.restaurant_id, restaurant: safeLabel(o.restaurant), items: o.items,
  total: o.total, eta_min: o.eta_min, placed_at: new Date(o.created_at).toISOString(),
});
const SELECT = 'SELECT o.*, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id=o.restaurant_id';

export async function listOrders(db: Db, user: User, limit = 10) {
  const rows = await db.query<OrderRow>(`${SELECT} WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT $2`, [user.id, limit]);
  return rows.map(shape);
}

/** The given order, or the latest one. Scoped to the user, so other users' ids are "not found". */
export async function trackOrder(db: Db, user: User, orderId?: string) {
  const rows = await db.query<OrderRow>(
    `${SELECT} WHERE o.user_id=$1 ${orderId ? 'AND o.id=$2' : ''} ORDER BY o.created_at DESC LIMIT 1`,
    orderId ? [user.id, orderId] : [user.id]);
  if (!rows.length) throw new AppError('NOT_FOUND', 'No such order', 404);
  return shape(rows[0]);
}

export async function cancelOrder(db: Db, user: User, orderId: string) {
  const done = await db.query(
    `UPDATE orders SET status='CANCELLED', updated_at=now() WHERE id=$1 AND user_id=$2 AND status IN ('PLACED','ACCEPTED') RETURNING id`,
    [orderId, user.id]);
  const order = await trackOrder(db, user, orderId);
  if (!done.length) throw new AppError('CANNOT_CANCEL', `Order is ${order.status}; it can only be cancelled before cooking starts`, 409);
  orderEvents.emit(user.id, order);
  return order;
}

/** Moves every due order one step along the lifecycle. */
export async function advanceOrders(db: Db, stepSeconds = config.simStepSeconds) {
  for (let i = LIFECYCLE.length - 2; i >= 0; i--) {
    const moved = await db.query<{ id: string; user_id: string }>(
      `UPDATE orders SET status=$2, updated_at=now() WHERE status=$1 AND updated_at <= now() - make_interval(secs => $3) RETURNING id, user_id`,
      [LIFECYCLE[i], LIFECYCLE[i + 1], stepSeconds]);
    for (const m of moved) {
      const [row] = await db.query<OrderRow>(`${SELECT} WHERE o.id=$1`, [m.id]);
      orderEvents.emit(m.user_id, shape(row));
    }
  }
}

export function startSimulator(db: Db) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await advanceOrders(db); } catch (e) { console.error('simulator', e); } finally { busy = false; }
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
