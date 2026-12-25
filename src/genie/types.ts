import type { CartView } from '../commerce/cart.js';
import type { Constraints } from './parse.js';

export type AgentEvent =
  | { type: 'tool'; name: string; args: unknown; ok: boolean; summary: string; ms: number }
  | { type: 'text'; delta: string }
  | { type: 'cart'; cart: CartView }
  | { type: 'done'; metrics: TurnMetrics };

export interface TurnMetrics { toolCalls: number; promptTokens: number; completionTokens: number; planner: 'llm' | 'rules'; ms: number }

export interface Session {
  history: { role: 'user' | 'assistant'; content: string }[];
  limits: Constraints;
  pending?: { confirmationId: string; total: number; high: boolean; over: boolean; reconfirmed: boolean };
  askedClarification: boolean;
  lastDishId?: string;
}

export interface Ctx {
  session: Session;
  /** Calls an MCP tool; the session's limits are added to the arguments in code. */
  call<T = any>(name: string, args?: Record<string, unknown>): Promise<{ ok: boolean; data: T }>;
  say(text: string): void;
  cartChanged(): void;
}
