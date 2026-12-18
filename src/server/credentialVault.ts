/**
 * Encryption for third-party credentials that EstateMaster must be able to USE (so they cannot be hashed):
 * each landlord's own Safaricom Daraja keys.
 *
 *  - AES-256-GCM, a fresh random IV per value, and the owner's id bound in as additional authenticated data,
 *    so a sealed value copied from one landlord's record to another's fails to open.
 *  - The key is derived (HKDF-SHA256) from CREDENTIALS_ENCRYPTION_KEY, or from LINK_SIGNING_SECRET when that is not set.
 *    It lives only in the server's environment, never in the database. A database leak alone reveals nothing.
 *  - CREDENTIALS_ENCRYPTION_KEY_PREVIOUS lets the key be rotated without losing stored values.
 *
 * Callback secrets for each landlord are DERIVED (HMAC) rather than stored, and can be rotated by bumping a counter.
 */
import crypto from 'crypto';

const VERSION = 'v1';

function masterSecrets(): string[] {
  const cur = process.env.CREDENTIALS_ENCRYPTION_KEY || process.env.LINK_SIGNING_SECRET || process.env.SESSION_SECRET || '';
  const prev = process.env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS || '';
  const out = [cur, prev].filter((s) => s.length >= 16);
  if (out.length) return out;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CREDENTIALS_ENCRYPTION_KEY (or LINK_SIGNING_SECRET) must be set to store landlord M-Pesa credentials.');
  }
  return ['dev-only-credentials-key-not-for-production'];
}

function deriveKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.from('estatemaster/credential-vault'), Buffer.from('aes-256-gcm/v1'), 32));
}

const b64 = (b: Buffer) => b.toString('base64url');

/** Seals a JSON-serialisable value for `ownerId`. */
export function sealCredentials(value: unknown, ownerId: string): string {
  const key = deriveKey(masterSecrets()[0]);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`estatemaster|${ownerId}`));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [VERSION, b64(iv), b64(cipher.getAuthTag()), b64(ct)].join('.');
}

/** Opens a sealed value. Returns null when it is malformed, tampered with, belongs to someone else, or the key changed. */
export function openCredentials<T = any>(sealed: string, ownerId: string): T | null {
  const parts = String(sealed || '').split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  let iv: Buffer, tag: Buffer, ct: Buffer;
  try { iv = Buffer.from(parts[1], 'base64url'); tag = Buffer.from(parts[2], 'base64url'); ct = Buffer.from(parts[3], 'base64url'); } catch { return null; }
  if (iv.length !== 12 || tag.length !== 16) return null;
  for (const secret of masterSecrets()) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
      d.setAAD(Buffer.from(`estatemaster|${ownerId}`));
      d.setAuthTag(tag);
      return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8')) as T;
    } catch { /* try the previous key */ }
  }
  return null;
}

/** The secret that makes one landlord's callback URL unguessable. Derived, never stored; bump `version` to rotate. */
export function landlordCallbackSecret(landlordId: string, version = 1): string {
  return crypto.createHmac('sha256', deriveKey(masterSecrets()[0])).update(`callback|${landlordId}|${version}`).digest('hex').slice(0, 40);
}

/** Constant-time check against the current secret and, while a rotation is in flight, the previous one. */
export function callbackSecretMatches(landlordId: string, version: number, given: string): boolean {
  const ok = (expected: string) => {
    const a = Buffer.from(given || ''), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  // Keys derived from the previous master secret are accepted too, so a key rotation does not orphan registered URLs.
  const all = masterSecrets().map((s) => crypto.createHmac('sha256', deriveKey(s)).update(`callback|${landlordId}|${version}`).digest('hex').slice(0, 40));
  return all.map(ok).some(Boolean);
}

/** Shows only the tail of a key so a landlord can recognise which one is stored. */
export const keyHint = (v: string) => (v && v.length > 4 ? `••••${v.slice(-4)}` : '••••');
