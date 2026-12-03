// Appels minimaux à l'API Stripe (sans dépendance) et vérification des webhooks.
import crypto from 'node:crypto';

const BASE = () => (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
export const stripeReady = () => !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_MONTH);
export const testMode = () => String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_');

function form(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

export async function stripe(method, path, params) {
  const url = `${BASE()}/v1/${path}`;
  const body = params && method !== 'GET' ? form(params).join('&') : undefined;
  const q = params && method === 'GET' ? '?' + form(params).join('&') : '';
  const res = await fetch(url + q, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      'Stripe-Version': '2024-06-20',
    },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(`Stripe : ${(data.error && data.error.message) || res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

/** Vérifie l'en-tête Stripe-Signature (t=…,v1=…) d'un webhook. */
export function verifyWebhook(raw, header, secret, tolerance = 300) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(String(header).split(',').map((p) => p.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k, v]));
  const sigs = String(header).split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > tolerance) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/** Statut Stripe → statut du compte. */
export function statusFromSub(sub) {
  return sub.status; // active, trialing, past_due, unpaid, canceled, incomplete, incomplete_expired, paused
}
