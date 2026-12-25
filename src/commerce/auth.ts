import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { AppError } from './errors.js';
import { DIETS, normalizeAllergens, type Diet } from './rules.js';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface User {
  id: string;
  email: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
}

export const profileSchema = z.object({
  diet: z.enum(DIETS as [Diet, ...Diet[]]).default('nonveg'),
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string().max(60).optional(),
  address: z.string().max(200).optional(),
  budget: z.number().int().positive().max(100000).default(500),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export const credentialsSchema = z.object({ email: z.string().email().max(120), password: z.string().min(8).max(200) });

const USER_COLS = 'id,email,address,city,lat,lng,diet,allergens,budget';

/** Resolves a city name against the seeded restaurants and picks a delivery point. */
async function locate(db: Db, city?: string, lat?: number, lng?: number) {
  const rows = await db.query<{ city: string; lat: number; lng: number }>(
    `SELECT city, avg(lat) AS lat, avg(lng) AS lng FROM restaurants
     ${city ? 'WHERE lower(city) = lower($1)' : ''} GROUP BY city ORDER BY city LIMIT 1`,
    city ? [canonicalCity(city)] : [],
  );
  if (!rows.length) {
    const all = await db.query<{ city: string }>('SELECT DISTINCT city FROM restaurants ORDER BY city');
    throw new AppError('UNKNOWN_CITY', `We don't deliver in "${city}". Cities: ${all.map((c) => c.city).join(', ')}`);
  }
  return { city: rows[0].city, lat: lat ?? Number(rows[0].lat), lng: lng ?? Number(rows[0].lng) };
}
const canonicalCity = (c: string) => ({ bangalore: 'Bengaluru', bombay: 'Mumbai', gurgaon: 'Gurugram', 'new delhi': 'Delhi' })[c.toLowerCase()] ?? c;

export async function createUser(db: Db, creds: { email: string; password: string }, input: unknown): Promise<User> {
  const p = profileSchema.parse(input);
  const loc = await locate(db, p.city, p.lat, p.lng);
  const salt = randomBytes(16);
  const hash = `${salt.toString('hex')}:${(await scrypt(creds.password, salt, 32)).toString('hex')}`;
  const rows = await db.query<User>(
    `INSERT INTO users (id,email,password_hash,address,city,lat,lng,diet,allergens,budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (email) DO NOTHING RETURNING ${USER_COLS}`,
    [randomUUID(), creds.email.toLowerCase(), hash, p.address ?? `Central ${loc.city}`, loc.city, loc.lat, loc.lng,
      p.diet, JSON.stringify(normalizeAllergens(p.allergens)), p.budget],
  );
  if (!rows.length) throw new AppError('EMAIL_TAKEN', 'That email is already registered', 409);
  return rows[0];
}

export async function updateProfile(db: Db, user: User, input: unknown): Promise<User> {
  const p = profileSchema.parse({ ...user, lat: undefined, lng: undefined, ...(input as object) });
  const loc = await locate(db, p.city, p.lat ?? (p.city === user.city ? user.lat : undefined), p.lng ?? (p.city === user.city ? user.lng : undefined));
  const [row] = await db.query<User>(
    `UPDATE users SET address=$2, city=$3, lat=$4, lng=$5, diet=$6, allergens=$7, budget=$8 WHERE id=$1 RETURNING ${USER_COLS}`,
    [user.id, p.address ?? user.address, loc.city, loc.lat, loc.lng, p.diet, JSON.stringify(normalizeAllergens(p.allergens)), p.budget],
  );
  return row;
}

export async function issueToken(db: Db, userId: string): Promise<string> {
  const token = `twg_${randomBytes(24).toString('base64url')}`;
  await db.query(`INSERT INTO tokens (token_hash,user_id,expires_at) VALUES ($1,$2, now() + interval '30 days')`, [sha(token), userId]);
  return token;
}

export async function login(db: Db, email: string, password: string) {
  const [u] = await db.query<{ id: string; password_hash: string }>('SELECT id,password_hash FROM users WHERE email=$1', [email.toLowerCase()]);
  const [salt, hash] = (u?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`).split(':');
  const got = await scrypt(password, Buffer.from(salt, 'hex'), 32);
  if (!u || !timingSafeEqual(got, Buffer.from(hash, 'hex'))) throw new AppError('BAD_LOGIN', 'Wrong email or password', 401);
  return issueToken(db, u.id);
}

export async function userForToken(db: Db, header: string | undefined): Promise<User> {
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (token) {
    const [u] = await db.query<User>(
      `SELECT ${USER_COLS.split(',').map((c) => `u.${c}`).join(',')} FROM tokens t JOIN users u ON u.id=t.user_id
       WHERE t.token_hash=$1 AND t.expires_at > now()`,
      [sha(token)],
    );
    if (u) return u;
  }
  throw new AppError('UNAUTHORIZED', 'Missing or invalid bearer token', 401);
}

export async function createEvalUser(db: Db, profile: unknown) {
  const id = randomUUID();
  const user = await createUser(db, { email: `eval-${id}@twiggy.test`, password: randomBytes(24).toString('base64url') }, profile);
  return { user, token: await issueToken(db, user.id) };
}
