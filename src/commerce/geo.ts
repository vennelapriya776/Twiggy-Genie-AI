import { config } from '../config.js';

export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(bLat - aLat) / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const travelMin = (km: number) => Math.ceil((km / config.travelSpeedKmph) * 60);

function minutesNow(now: Date) {
  const fixed = config.clock()?.split(':').map(Number);
  if (fixed) return fixed[0] * 60 + fixed[1];
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hour12: false })
    .format(now)
    .split(':')
    .map(Number);
  return (h % 24) * 60 + m;
}

/** Open if the flag is set and the local time is inside opening hours (which may cross midnight). */
export function isOpen(r: { is_open: boolean; opens: string | null; closes: string | null }, now = new Date()) {
  if (!r.is_open) return false;
  if (!r.opens || !r.closes || !config.enforceOpenHours()) return true;
  const toMin = (t: string) => Number(t.split(':')[0]) * 60 + Number(t.split(':')[1] ?? 0);
  const o = toMin(r.opens);
  const c = toMin(r.closes);
  const t = minutesNow(now);
  if (o === c) return true;
  return o < c ? t >= o && t < c : t >= o || t < c;
}
