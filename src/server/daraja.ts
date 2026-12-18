/**
 * Safaricom Daraja client + per-landlord credential storage.
 *
 * Two kinds of credentials exist and they must never be mixed up:
 *   - PLATFORM credentials (server environment variables): used ONLY for the landlord's annual licence fee,
 *     which is paid to EstateMaster's own shortcode.
 *   - LANDLORD credentials (this module, encrypted at rest): used for RENT, so a tenant's money goes to the
 *     paybill / till of the landlord who owns the invoice, and nowhere else. There is deliberately no fallback
 *     from a landlord to the platform shortcode.
 */
import crypto from 'crypto';
import { getStore } from './store.js';
import { COLLECTIONS } from './db.js';
import { openCredentials, sealCredentials } from './credentialVault.js';
import type { Landlord } from '../types.js';

export type DarajaEnv = 'sandbox' | 'production';
export type TransactionType = 'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline';

export interface DarajaCreds {
  source: 'platform' | 'landlord';
  landlordId?: string;
  consumerKey: string; consumerSecret: string; passkey: string;
  /** BusinessShortCode: the paybill number, or the head-office/store number for a till. */
  shortcode: string;
  /** PartyB: where the money lands - the paybill number, or the till number. */
  partyB: string;
  transactionType: TransactionType;
  env: DarajaEnv;
  baseUrl: string;
}

/** What is stored for a landlord. The three secrets are inside `sealed`; nothing here is secret. */
export interface MpesaCredentialDoc {
  id: string; // = landlordId
  landlordId: string;
  environment: DarajaEnv;
  kind: 'paybill' | 'till';
  shortcode: string;
  partyB: string;
  transactionType: TransactionType;
  sealed: string;
  keyHint: string;
  callbackVersion: number;
  verifiedAt?: string;
  c2bRegisteredAt?: string;
  c2bError?: string;
  createdAt: string; updatedAt: string; updatedBy: string;
}

const clean = (v?: string) => (v || '').trim().replace(/^["'`]|["'`]$/g, '').trim();
export const digitsOnly = (v: unknown) => String(v ?? '').replace(/\D/g, '');
export const baseUrlFor = (env: DarajaEnv) => (env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');

// ----------------------------------------------------------------------------- platform (licence fee)
export function getDarajaConfig() {
  const consumerKey = clean(process.env.MPESA_CONSUMER_KEY);
  const consumerSecret = clean(process.env.MPESA_CONSUMER_SECRET);
  const passkey = clean(process.env.MPESA_PASSKEY);
  const shortcode = clean(process.env.MPESA_SHORTCODE);
  const isProduction = ['production', 'live'].includes(clean(process.env.MPESA_ENVIRONMENT).toLowerCase());
  const env: DarajaEnv = isProduction ? 'production' : 'sandbox';
  return {
    consumerKey, consumerSecret, passkey, shortcode,
    partyB: clean(process.env.MPESA_PARTYB) || shortcode,
    transactionType: (clean(process.env.MPESA_TRANSACTION_TYPE) || 'CustomerPayBillOnline') as TransactionType,
    isConfigured: Boolean(consumerKey && consumerSecret && passkey && shortcode),
    isProduction, env, baseUrl: baseUrlFor(env),
    callbackSecret: clean(process.env.MPESA_CALLBACK_SECRET)
  };
}

export function platformCreds(): DarajaCreds | null {
  const c = getDarajaConfig();
  if (!c.isConfigured) return null;
  return { source: 'platform', consumerKey: c.consumerKey, consumerSecret: c.consumerSecret, passkey: c.passkey, shortcode: c.shortcode, partyB: c.partyB, transactionType: c.transactionType, env: c.env, baseUrl: c.baseUrl };
}

// ----------------------------------------------------------------------------- HTTP + token
export async function timedFetch(url: string, init: RequestInit, ms = 12_000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(t); }
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
let lastPlatformAuthError: string | null = null;
export const platformAuthError = () => lastPlatformAuthError;

/** Tokens are cached per credential set (never shared across landlords). */
export async function getDarajaToken(c: DarajaCreds): Promise<{ token: string | null; error?: string }> {
  const cacheKey = crypto.createHash('sha256').update(`${c.env}|${c.consumerKey}|${c.consumerSecret}`).digest('hex');
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now() + 60_000) return { token: hit.token };
  let error: string | undefined;
  try {
    const r = await timedFetch(`${c.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${Buffer.from(`${c.consumerKey}:${c.consumerSecret}`).toString('base64')}` }
    });
    if (!r.ok) error = `Safaricom rejected the consumer key/secret (${r.status}). Check them, and that they belong to the ${c.env} environment.`;
    else {
      const d = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: string };
      if (!d.access_token) error = 'Safaricom returned no access token.';
      else {
        if (tokenCache.size > 300) tokenCache.delete(tokenCache.keys().next().value as string);
        tokenCache.set(cacheKey, { token: d.access_token, expiresAt: Date.now() + parseInt(d.expires_in || '3599', 10) * 1000 });
        if (c.source === 'platform') lastPlatformAuthError = null;
        return { token: d.access_token };
      }
    }
  } catch (e: any) {
    error = `Could not reach Safaricom (${e?.name === 'AbortError' ? 'timeout' : e?.message}).`;
  }
  if (c.source === 'platform') lastPlatformAuthError = error || null;
  return { token: null, error };
}

export function darajaTimestamp(): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date());
  const m: Record<string, string> = {};
  parts.forEach((p) => { m[p.type] = p.value; });
  return `${m.year}${m.month}${m.day}${m.hour}${m.minute}${m.second}`;
}

export const stkPassword = (c: DarajaCreds, ts: string) => Buffer.from(`${c.shortcode}${c.passkey}${ts}`).toString('base64');

/** Daraja STK Query: the authoritative answer to "did this checkout succeed?", asked with the SAME credentials that started it. */
export async function stkQuery(c: DarajaCreds, checkoutRequestId: string): Promise<{ state: 'success' | 'failed' | 'pending' | 'unknown'; desc?: string }> {
  const { token, error } = await getDarajaToken(c);
  if (!token) return { state: 'unknown', desc: error || 'Daraja not reachable' };
  const ts = darajaTimestamp();
  try {
    const r = await timedFetch(`${c.baseUrl}/mpesa/stkpushquery/v1/query`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ BusinessShortCode: c.shortcode, Password: stkPassword(c, ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId })
    });
    const d: any = await r.json().catch(() => ({}));
    if (d?.errorCode === '500.001.1001' || /still under processing/i.test(String(d?.errorMessage || ''))) return { state: 'pending', desc: 'The request is still being processed.' };
    if (d?.ResultCode === undefined) return { state: 'unknown', desc: String(d?.errorMessage || d?.ResponseDescription || 'No result').slice(0, 200) };
    return Number(d.ResultCode) === 0 ? { state: 'success', desc: d.ResultDesc } : { state: 'failed', desc: String(d.ResultDesc || 'Payment was not completed.') };
  } catch (e: any) {
    return { state: 'unknown', desc: e?.message };
  }
}

// ----------------------------------------------------------------------------- landlord credentials
export const getCredentialDoc = (landlordId: string) => getStore().get<MpesaCredentialDoc>(COLLECTIONS.MPESA_CREDENTIALS, landlordId);

/** Decrypts a stored record into usable credentials. Null if it cannot be read (tampered, wrong owner, key changed). */
export function openCredentialDoc(doc: MpesaCredentialDoc): DarajaCreds | null {
  const s = openCredentials<{ consumerKey: string; consumerSecret: string; passkey: string }>(doc.sealed, doc.landlordId);
  if (!s?.consumerKey || !s.consumerSecret || !s.passkey) return null;
  return {
    source: 'landlord', landlordId: doc.landlordId,
    consumerKey: s.consumerKey, consumerSecret: s.consumerSecret, passkey: s.passkey,
    shortcode: doc.shortcode, partyB: doc.partyB, transactionType: doc.transactionType,
    env: doc.environment, baseUrl: baseUrlFor(doc.environment)
  };
}

export function sealCredentialDoc(landlordId: string, secrets: { consumerKey: string; consumerSecret: string; passkey: string }) {
  return { sealed: sealCredentials(secrets, landlordId), keyHint: `••••${secrets.consumerKey.slice(-4)}` };
}

export type CredProblem = 'not-connected' | 'unreadable' | 'number-changed';

/**
 * Credentials to use for a NEW rent payment. The connected number must still be the one on the landlord's profile,
 * so tenants are never shown one number and charged to another.
 */
export async function loadRentCreds(landlordId: string | undefined): Promise<{ creds?: DarajaCreds; doc?: MpesaCredentialDoc; problem?: CredProblem }> {
  if (!landlordId) return { problem: 'not-connected' };
  const doc = await getCredentialDoc(landlordId);
  if (!doc) return { problem: 'not-connected' };
  const landlord = await getStore().get<Landlord>(COLLECTIONS.LANDLORDS, landlordId);
  const profileNumber = doc.kind === 'till' ? digitsOnly(landlord?.mpesaTillNumber) : digitsOnly(landlord?.mpesaPaybill);
  if (!landlord || !profileNumber || profileNumber !== doc.partyB) return { doc, problem: 'number-changed' };
  const creds = openCredentialDoc(doc);
  if (!creds) return { doc, problem: 'unreadable' };
  return { creds, doc };
}

/** Is "pay by M-Pesa prompt" currently available for this landlord's tenants? */
export async function rentStkAvailable(landlordId: string | undefined, testMode: boolean): Promise<boolean> {
  if (testMode) return true;
  return Boolean((await loadRentCreds(landlordId)).creds);
}
