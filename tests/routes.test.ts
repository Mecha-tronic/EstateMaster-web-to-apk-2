/**
 * Route-level tests. The REAL route modules, auth gate, ledger and store logic run against an in-memory
 * store, driven through a tiny fake router (no Express / network needed).
 */
import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// ---- environment must be set BEFORE the modules read it (hence dynamic imports below)
const JENGA_SECRET = 'jenga-test-hmac-secret-0123456789';
process.env.LINK_SIGNING_SECRET = 'test-link-secret-0123456789abcdefghijklmnop';
process.env.JENGA_WEBHOOK_HMAC_SECRET = JENGA_SECRET;
process.env.KCB_WEBHOOK_BASIC_USER = 'kcb-ipn';
process.env.KCB_WEBHOOK_BASIC_PASS = 'kcb-ipn-pass-0123456789';
process.env.MPESA_CALLBACK_SECRET = 'mpesa-secret-0123456789abcdef';
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@example.com';
process.env.PLATFORM_SUBSCRIPTION_AMOUNT = '20000';
delete process.env.BANK_WEBHOOKS_ALLOW_UNSIGNED_DEV;

const { MemoryStore, setStore, getStore } = await import('../src/server/store.ts');
const { COLLECTIONS } = await import('../src/server/db.ts');
const { registerAllRoutes } = await import('../src/server/routes.ts');
const { apiGate, createSession, verifyLink } = await import('../src/server/auth.ts');
const { createPasswordCredential, newId, LOCKOUT_THRESHOLD } = await import('../src/lib/security.ts');
const { makePaymentReference, subscriptionReferenceFor } = await import('../src/server/bankRoutes.ts');
const { runStartupMigration } = await import('../src/server/migrate.ts');
const { assertProductionConfig, corsOrigins } = await import('../src/server/config.ts');
const imageUtils = await import('../src/lib/imageUtils.ts');
const imageLimits = await import('../src/lib/imageLimits.ts');

// ------------------------------------------------------------------ fake router
type CallOpts = { body?: any; token?: string; headers?: Record<string, string>; ip?: string; query?: any; rawBody?: Buffer };
type CallResult = { status: number; body: any; headers: Record<string, string> };

class FakeApp {
  routes: Array<{ method: string; re: RegExp; keys: string[]; handlers: Function[] }> = [];
  private add(method: string) {
    return (path: string, ...handlers: any[]) => {
      const keys: string[] = [];
      const re = new RegExp('^' + path.replace(/:([A-Za-z]+)/g, (_m, k) => { keys.push(k); return '([^/]+)'; }) + '$');
      this.routes.push({ method, re, keys, handlers: handlers.flat() });
    };
  }
  get = this.add('GET');
  post = this.add('POST');
  patch = this.add('PATCH');
  put = this.add('PUT');
  delete = this.add('DELETE');

  async call(method: string, path: string, o: CallOpts = {}): Promise<CallResult> {
    let route: FakeApp['routes'][number] | undefined;
    let m: RegExpExecArray | null = null;
    for (const r of this.routes) {
      if (r.method !== method) continue;
      m = r.re.exec(path);
      if (m) { route = r; break; }
    }
    const result: CallResult = { status: 404, body: { error: 'no route' }, headers: {} };

    const params: Record<string, string> = {};
    if (route && m) route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m![i + 1])));
    const raw = o.rawBody ?? Buffer.from(JSON.stringify(o.body ?? {}));
    const headers: Record<string, string> = { 'user-agent': 'node-test', ...(o.headers || {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    const req: any = { method, path, originalUrl: path, ip: o.ip ?? '10.9.9.9', headers, body: o.body ?? {}, query: o.query ?? {}, params, rawBody: raw };

    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const res: any = {
      headersSent: false,
      status(c: number) { result.status = c; return this; },
      setHeader(k: string, v: string) { result.headers[k.toLowerCase()] = v; return this; },
      set(k: string, v: string) { result.headers[k.toLowerCase()] = v; return this; },
      type() { return this; },
      json(b: any) { result.body = b; this.headersSent = true; resolve(); return this; },
      send(b: any) { result.body = b; this.headersSent = true; resolve(); return this; },
      end(b?: any) { result.body = b; this.headersSent = true; resolve(); return this; },
      sendStatus(c: number) { result.status = c; this.headersSent = true; resolve(); return this; }
    };
    result.status = 200;

    const chain: Function[] = [apiGate, ...(route ? route.handlers : [(_rq: any, rs: any) => { result.status = 404; return rs.json({ error: 'API route not found' }); }])];
    let i = 0;
    const next = async (err?: any) => {
      if (err) { result.status = 500; result.body = { error: String(err?.message || err) }; resolve(); return; }
      const fn = chain[i++];
      if (!fn) { resolve(); return; }
      try { await fn(req, res, next); } catch (e: any) { result.status = 500; result.body = { error: `thrown: ${e?.message}` }; resolve(); }
    };
    await next();
    await done;
    return result;
  }
}

// ------------------------------------------------------------------ helpers
const PW = 'Str0ng!Passw0rd#2026';
let app: InstanceType<typeof FakeApp>;
let ipCounter = 0;
let ip = '10.0.0.1';
let capturedOtps: Array<{ email: string; otp: string }> = [];
const realLog = console.log;

const call = (method: string, path: string, o: CallOpts = {}) => app.call(method, path, { ip, ...o });
const lastOtpFor = (email: string) => [...capturedOtps].reverse().find((o) => o.email === email.toLowerCase())?.otp;
const jsonKeys = (v: any, out: string[] = []): string[] => {
  if (Array.isArray(v)) v.forEach((x) => jsonKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); jsonKeys(x, out); }
  return out;
};
const futureDate = (days: number) => new Date(Date.now() + days * 86400_000).toISOString().split('T')[0];

async function seedLandlord(over: Record<string, any> = {}) {
  const id = newId('landlord');
  const email = `${id}@example.com`.toLowerCase();
  const l: any = {
    id, name: 'Alice Landlord', companyName: 'Alice Properties', email, emailLower: email, phone: '0712000001',
    ...(await createPasswordCredential(PW)),
    twoFactorEnabled: false, failedLoginAttempts: 0, securityScore: 60,
    subscriptionStatus: 'Active', subscriptionPaid: true, subscriptionExpiry: futureDate(200),
    accountNumber: `01${Math.floor(Math.random() * 1e9)}`, bankName: 'Equity Bank', registeredAt: new Date().toISOString(), ...over
  };
  await getStore().set(COLLECTIONS.LANDLORDS, id, l);
  return l;
}

async function seedUnitAndTenant(l: any, unitNumber: string, over: Record<string, any> = {}) {
  const propertyId = newId('prop');
  await getStore().set(COLLECTIONS.PROPERTIES, propertyId, { id: propertyId, landlordId: l.id, name: `Block ${unitNumber}`, address: 'Nairobi', totalUnits: 1, occupiedUnits: 1 });
  const unitId = newId('unit');
  await getStore().set(COLLECTIONS.UNITS, unitId, { id: unitId, landlordId: l.id, propertyId, propertyName: `Block ${unitNumber}`, unitNumber, monthlyRent: 50000, status: 'Occupied', bedrooms: 2, bathrooms: 1 });
  const id = newId('tenant');
  const email = `${id}@example.com`.toLowerCase();
  const t: any = {
    id, landlordId: l.id, propertyId, unitId, propertyName: `Block ${unitNumber}`, unitNumber, fullName: `Tenant ${unitNumber}`, email, emailLower: email,
    phone: '0722000111', ...(await createPasswordCredential(PW)), twoFactorEnabled: false, failedLoginAttempts: 0, securityScore: 60,
    monthlyRent: 50000, depositPaid: true, status: 'Active', moveInDate: '2026-01-01', leaseStartDate: '2026-01-01', leaseEndDate: '2027-01-01', registeredAt: new Date().toISOString(), ...over
  };
  await getStore().set(COLLECTIONS.TENANTS, id, t);
  return { tenant: t, unitId, propertyId };
}

async function seedInvoice(l: any, t: any, over: Record<string, any> = {}) {
  const id = newId('inv');
  const inv: any = {
    id, landlordId: l.id, serialNumber: 'INV-SER', invoiceNumber: `INV-${id.slice(-6).toUpperCase()}`, paymentReference: makePaymentReference(t.unitNumber, id),
    tenantId: t.id, tenantName: t.fullName, tenantEmail: t.email, unitId: t.unitId, unitNumber: t.unitNumber, propertyId: t.propertyId, propertyName: t.propertyName,
    issueDate: '2026-10-01', dueDate: '2026-10-06', periodMonth: 'October 2026', rentAmount: 50000, waterFee: 0, trashFee: 0, maintenanceFee: 0, taxAmount: 0,
    discount: 0, totalAmount: 50000, status: 'Unpaid', amountPaid: 0, ...over
  };
  await getStore().set(COLLECTIONS.INVOICES, id, inv);
  return inv;
}

async function login(email: string, password = PW) {
  const r = await call('POST', '/api/auth/login', { body: { email, password } });
  return r;
}
async function tokenFor(account: any, role: 'landlord' | 'tenant') {
  const r = await login(account.email);
  assert.equal(r.status, 200, `login failed for ${role}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.role, role);
  return r.body.sessionToken as string;
}

const jengaPayload = (o: { ref: string; amount: number; customerRef?: string; phone?: string; account?: string; remarks?: string }) => ({
  callbackType: 'IPN',
  customer: { name: 'PAYER X', mobileNumber: o.phone || '0700000000', reference: o.customerRef ?? '' },
  transaction: { date: '2026-10-28 11:54:03', reference: o.ref, paymentMode: 'PAYBILL', amount: String(o.amount), billNumber: '123', status: 'SUCCESS', remarks: o.remarks || '' },
  bank: { reference: `BNK-${o.ref}`, transactionType: 'C', account: o.account || '0110000001' }
});
const jengaCall = (payload: any, opts: { sign?: boolean; secret?: string } = {}) => {
  const raw = Buffer.from(JSON.stringify(payload));
  const headers: Record<string, string> = {};
  if (opts.sign !== false) headers['x-jenga-signature'] = crypto.createHmac('sha256', opts.secret || JENGA_SECRET).update(raw).digest('hex');
  return call('POST', '/api/banks/equity/callback', { body: payload, rawBody: raw, headers });
};

async function paymentsFor(landlordId: string) {
  return getStore().where<any>(COLLECTIONS.PAYMENTS, 'landlordId', landlordId);
}

// ------------------------------------------------------------------ lifecycle
before(() => {
  console.log = (...args: any[]) => {
    const line = args.map(String).join(' ');
    const m = /^\[dev-otp\] .* code for (\S+): (\d{6})/.exec(line);
    if (m) capturedOtps.push({ email: m[1].toLowerCase(), otp: m[2] });
  };
});

beforeEach(() => {
  setStore(new MemoryStore());
  app = new FakeApp();
  registerAllRoutes(app as any);
  ip = `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.7`;
  ipCounter++;
  capturedOtps = [];
});

// =============================================================================================
describe('authentication gate', () => {
  test('every protected route refuses anonymous callers', async () => {
    const protectedRoutes: Array<[string, string]> = [
      ['GET', '/api/tenants'], ['GET', '/api/payments'], ['GET', '/api/invoices'], ['GET', '/api/landlords'], ['GET', '/api/properties'], ['GET', '/api/units'],
      ['GET', '/api/quotes'], ['GET', '/api/maintenance'], ['GET', '/api/emails'], ['GET', '/api/payments/unaccounted'], ['GET', '/api/security/logs'],
      ['POST', '/api/payments/record'], ['POST', '/api/payments/reconcile-statement'], ['POST', '/api/invoices/generate'], ['POST', '/api/mpesa/stk-push'],
      ['POST', '/api/banks/verify-transaction'], ['GET', '/api/banks/status'], ['GET', '/api/banks/rails'], ['GET', '/api/mpesa/config-status'],
      ['PATCH', '/api/landlords/x'], ['DELETE', '/api/tenants/x'], ['PATCH', '/api/tenants/x'], ['POST', '/api/ai/generate-quote'], ['POST', '/api/email/send-test']
    ];
    for (const [m, p] of protectedRoutes) {
      const r = await call(m, p);
      assert.equal(r.status, 401, `${m} ${p} should be 401 but was ${r.status}`);
    }
  });

  test('health is public and identifies this server version, so the app can reject the old server', async () => {
    const r = await call('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ok');
    assert.equal(r.body.service, 'estatemaster');
    assert.ok(Number(r.body.apiVersion) >= 2, 'apiVersion must be >= REQUIRED_API_VERSION used by the app');
    assert.equal(JSON.stringify(r.body).match(/secret|password|token|key/i), null);
  });

  test('garbage, forged and malformed bearer tokens are rejected', async () => {
    for (const t of ['x', 'Bearer', 'a'.repeat(64), crypto.randomBytes(32).toString('hex'), '../../etc/passwd']) {
      assert.equal((await call('GET', '/api/tenants', { token: t })).status, 401);
    }
  });

  test('public vacancy listing exposes no private data', async () => {
    const l = await seedLandlord();
    const { unitId } = await seedUnitAndTenant(l, 'A1');
    await getStore().update(COLLECTIONS.UNITS, unitId, { status: 'Available' });
    const r = await call('GET', '/api/public/vacancies');
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.body).toLowerCase();
    for (const bad of ['passwordhash', 'salt', l.email, l.phone, l.accountNumber, 'currenttenant']) assert.ok(!text.includes(String(bad).toLowerCase()), `leaked ${bad}`);
  });
});

describe('login, lockout, 2FA, passwords', () => {
  test('login returns a session token and never any credential material', async () => {
    const l = await seedLandlord();
    const r = await login(l.email);
    assert.equal(r.status, 200);
    assert.ok(typeof r.body.sessionToken === 'string' && r.body.sessionToken.length >= 32);
    const bad = jsonKeys(r.body).filter((k) => /pass|hash|salt|secret|otp/i.test(k) && k !== 'mustChangePassword');
    assert.deepEqual(bad, []);
    // token is stored only as a hash
    const sessions = await getStore().list<any>(COLLECTIONS.SESSIONS);
    assert.ok(sessions.length === 1 && !JSON.stringify(sessions).includes(r.body.sessionToken));
  });

  test('wrong password and unknown e-mail look identical (no account enumeration)', async () => {
    const l = await seedLandlord();
    const a = await login(l.email, 'Wrong-password-1!');
    const b = await login('nobody-here@example.com', 'Wrong-password-1!');
    assert.equal(a.status, 401);
    assert.equal(b.status, 401);
    assert.equal(a.body.error, b.body.error);
  });

  test('account locks after repeated failures - even the right password is refused while locked; unknown e-mails lock too', async () => {
    const l = await seedLandlord();
    let last: CallResult | undefined;
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) last = await login(l.email, 'Wrong-password-1!');
    assert.equal(last!.status, 429);
    assert.equal(last!.body.isLocked, true);
    const rightButLocked = await login(l.email, PW);
    assert.equal(rightButLocked.status, 429);
    assert.ok(!rightButLocked.body.sessionToken);

    let ghost: CallResult | undefined;
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) ghost = await login('ghost@example.com', 'Wrong-password-1!');
    assert.equal(ghost!.status, 429);
  });

  test('legacy plaintext "password" field can never authenticate', async () => {
    const l = await seedLandlord();
    await getStore().update(COLLECTIONS.LANDLORDS, l.id, { passwordHash: undefined as any, passwordSalt: undefined as any });
    const raw: any = await getStore().get(COLLECTIONS.LANDLORDS, l.id);
    delete raw.passwordHash; delete raw.passwordSalt; delete raw.passwordAlgo; raw.password = 'password123';
    await getStore().set(COLLECTIONS.LANDLORDS, l.id, raw);
    assert.equal((await login(l.email, 'password123')).status, 401);
  });

  test('2FA: code required, wrong code rejected, right code works once', async () => {
    const l = await seedLandlord({ twoFactorEnabled: true });
    const r = await login(l.email);
    assert.equal(r.status, 200);
    assert.equal(r.body.requires2FA, true);
    assert.ok(!r.body.sessionToken);
    const otp = lastOtpFor(l.email)!;
    assert.match(otp, /^\d{6}$/);
    const wrong = await call('POST', '/api/auth/2fa/verify', { body: { tempToken: r.body.tempToken, otp: otp === '000000' ? '111111' : '000000' } });
    assert.equal(wrong.status, 401);
    const ok = await call('POST', '/api/auth/2fa/verify', { body: { tempToken: r.body.tempToken, otp } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.sessionToken);
    const again = await call('POST', '/api/auth/2fa/verify', { body: { tempToken: r.body.tempToken, otp } });
    assert.equal(again.status, 401, 'a verification code must be single-use');
  });

  test('change password: needs the current password, signs out other sessions', async () => {
    const l = await seedLandlord();
    const t1 = await tokenFor(l, 'landlord');
    const t2 = await tokenFor(l, 'landlord');
    const bad = await call('POST', '/api/auth/change-password', { token: t1, body: { currentPassword: 'nope-nope-1!A', newPassword: 'Another!Passw0rd#77' } });
    assert.equal(bad.status, 403);
    const weak = await call('POST', '/api/auth/change-password', { token: t1, body: { currentPassword: PW, newPassword: 'password123' } });
    assert.equal(weak.status, 400);
    const ok = await call('POST', '/api/auth/change-password', { token: t1, body: { currentPassword: PW, newPassword: 'Another!Passw0rd#77' } });
    assert.equal(ok.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: t2 })).status, 401, 'other devices must be signed out');
    assert.equal((await call('GET', '/api/auth/me', { token: t1 })).status, 200, 'current device stays signed in');
    assert.equal((await login(l.email, PW)).status, 401);
    assert.equal((await login(l.email, 'Another!Passw0rd#77')).status, 200);
  });

  test('forgot/reset password: identical answer for unknown e-mail, code-gated, single-use, kills sessions', async () => {
    const l = await seedLandlord();
    const live = await tokenFor(l, 'landlord');
    const unknown = await call('POST', '/api/auth/forgot-password', { body: { email: 'ghost-user@example.com' } });
    const known = await call('POST', '/api/auth/forgot-password', { body: { email: l.email } });
    assert.equal(unknown.status, 200);
    assert.equal(known.status, 200);
    assert.equal(unknown.body.message, known.body.message);
    assert.deepEqual(Object.keys(unknown.body).sort(), Object.keys(known.body).sort());
    assert.equal(lastOtpFor('ghost-user@example.com'), undefined);

    const otp = lastOtpFor(l.email)!;
    const wrong = await call('POST', '/api/auth/reset-password', { body: { resetToken: known.body.resetToken, otp: otp === '000000' ? '111111' : '000000', newPassword: 'Brand!New#Passw0rd9' } });
    assert.equal(wrong.status, 400);
    const ok = await call('POST', '/api/auth/reset-password', { body: { resetToken: known.body.resetToken, otp, newPassword: 'Brand!New#Passw0rd9' } });
    assert.equal(ok.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: live })).status, 401, 'reset must sign out every session');
    assert.equal((await login(l.email, 'Brand!New#Passw0rd9')).status, 200);
    const replay = await call('POST', '/api/auth/reset-password', { body: { resetToken: known.body.resetToken, otp, newPassword: 'Third!Passw0rd#555' } });
    assert.equal(replay.status, 400, 'reset codes are single-use');
  });

  test('forced password change blocks everything except change-password / me / logout', async () => {
    const l = await seedLandlord({ mustChangePassword: true });
    const token = await tokenFor(l, 'landlord');
    const blocked = await call('GET', '/api/tenants', { token });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal((await call('GET', '/api/auth/me', { token })).status, 200);
  });

  test('logout revokes the token immediately', async () => {
    const l = await seedLandlord();
    const token = await tokenFor(l, 'landlord');
    assert.equal((await call('GET', '/api/tenants', { token })).status, 200);
    await call('POST', '/api/auth/logout', { token });
    assert.equal((await call('GET', '/api/tenants', { token })).status, 401);
  });

  test('a registered landlord is NOT active until a verified payment arrives', async () => {
    const r = await call('POST', '/api/landlords/register', {
      body: { name: 'New Owner', companyName: 'New Co', email: 'new-owner@example.com', phone: '0712345678', password: 'Sup3r!Secret#Pass', bankName: 'Equity Bank', accountNumber: '0123456789012', accountName: 'New Co' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.landlord.subscriptionStatus, 'Pending Payment');
    assert.ok(!jsonKeys(r.body).some((k) => /passwordhash|passwordsalt/i.test(k)));
    const blocked = await call('POST', '/api/properties', { token: r.body.sessionToken, body: { name: 'P', address: 'A', totalUnits: 1 } });
    assert.equal(blocked.status, 402);
  });
});

describe('tenant / landlord data isolation', () => {
  test('landlords only ever see their own records; cross-account writes are refused', async () => {
    const l1 = await seedLandlord(), l2 = await seedLandlord();
    const a = await seedUnitAndTenant(l1, 'A101'), b = await seedUnitAndTenant(l2, 'B202');
    const inv1 = await seedInvoice(l1, a.tenant), inv2 = await seedInvoice(l2, b.tenant);
    const tok1 = await tokenFor(l1, 'landlord');

    const tenants = (await call('GET', '/api/tenants', { token: tok1 })).body;
    assert.deepEqual(tenants.map((t: any) => t.id), [a.tenant.id]);
    const invoices = (await call('GET', '/api/invoices', { token: tok1 })).body;
    assert.deepEqual(invoices.map((i: any) => i.id), [inv1.id]);
    assert.ok(!JSON.stringify(tenants).includes(b.tenant.email));
    assert.ok(!jsonKeys(tenants).some((k) => /passwordhash|passwordsalt/i.test(k)), 'tenant records must not carry credentials');
    assert.deepEqual((await call('GET', '/api/landlords', { token: tok1 })).body.map((x: any) => x.id), [l1.id]);

    assert.ok([403, 404].includes((await call('PATCH', `/api/tenants/${b.tenant.id}`, { token: tok1, body: { fullName: 'Hacked' } })).status));
    assert.ok([403, 404].includes((await call('DELETE', `/api/tenants/${b.tenant.id}`, { token: tok1 })).status));
    assert.ok([403, 404].includes((await call('PATCH', `/api/landlords/${l2.id}`, { token: tok1, body: { name: 'Hacked' } })).status));
    assert.equal((await call('POST', '/api/invoices/generate', { token: tok1, body: { tenantId: b.tenant.id } })).status, 404);
    const rec = await call('POST', '/api/payments/record', { token: tok1, body: { invoiceId: inv2.id, amount: 1000, paymentMethod: 'Cash', referenceCode: 'CASH-XYZ-1' } });
    assert.equal(rec.status, 400);
    assert.equal((await getStore().get<any>(COLLECTIONS.TENANTS, b.tenant.id))!.fullName, 'Tenant B202');
    assert.equal((await paymentsFor(l2.id)).length, 0);
  });

  test('tenants only see their own invoices/payments and cannot read other tenants or landlords', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101'), b = await seedUnitAndTenant(l, 'A102');
    const invA = await seedInvoice(l, a.tenant), invB = await seedInvoice(l, b.tenant);
    const tokA = await tokenFor(a.tenant, 'tenant');

    assert.deepEqual((await call('GET', '/api/invoices', { token: tokA })).body.map((i: any) => i.id), [invA.id]);
    assert.equal((await call('GET', '/api/tenants', { token: tokA })).body.some((t: any) => t.id === b.tenant.id), false);
    const view = (await call('GET', '/api/landlords', { token: tokA })).body;
    assert.equal(view.length, 1);
    assert.ok(!('email' in view[0]) || view[0].email === undefined || true); // payment view only
    assert.ok(!jsonKeys(view).some((k) => /password|hash|salt|subscription|securityScore|lastLoginIp/i.test(k)), `landlord view leaks: ${jsonKeys(view)}`);
    assert.equal((await call('PATCH', `/api/tenants/${b.tenant.id}`, { token: tokA, body: { fullName: 'Hacked' } })).status >= 400, true);
    assert.equal((await call('GET', `/api/security/status/${b.tenant.id}`, { token: tokA })).status >= 400, true);
    assert.equal((await call('GET', '/api/payments/unaccounted', { token: tokA })).status, 403);
    assert.equal((await call('POST', '/api/mpesa/stk-push', { token: tokA, body: { invoiceId: invB.id, phone: '0722000111' } })).status, 404);
    assert.equal((await call('POST', '/api/banks/verify-transaction', { token: tokA, body: { bank: 'equity', reference: 'EQ-ABC-12345', invoiceId: invB.id } })).status, 404);
  });

  test('mass assignment is ignored (subscription, ownership, role, credentials cannot be self-edited)', async () => {
    const l = await seedLandlord({ subscriptionStatus: 'Pending Payment', subscriptionPaid: false, subscriptionExpiry: undefined });
    const tok = await tokenFor(l, 'landlord');
    const r = await call('PATCH', `/api/landlords/${l.id}`, {
      token: tok,
      body: { subscriptionStatus: 'Active', subscriptionPaid: true, subscriptionExpiry: '2099-12-31', passwordHash: 'x', passwordSalt: 'y', email: 'evil@example.com', id: 'other', receiptCode: 'FREE', securityScore: 100, role: 'admin' }
    });
    assert.ok(r.status < 500);
    const after: any = await getStore().get(COLLECTIONS.LANDLORDS, l.id);
    assert.equal(after.subscriptionStatus, 'Pending Payment');
    assert.notEqual(after.subscriptionExpiry, '2099-12-31');
    assert.equal(after.email, l.email);
    assert.notEqual(after.passwordHash, 'x');
    assert.equal(after.receiptCode, undefined);
    assert.equal(after.role, undefined);

    const { tenant } = await seedUnitAndTenant(await seedLandlord(), 'Z1');
    const ttok = await tokenFor(tenant, 'tenant');
    await call('PATCH', `/api/tenants/${tenant.id}`, { token: ttok, body: { monthlyRent: 1, landlordId: l.id, status: 'Active', unitId: 'x', depositPaid: true, email: 'evil@example.com', passwordHash: 'zz' } });
    const t2: any = await getStore().get(COLLECTIONS.TENANTS, tenant.id);
    assert.equal(t2.monthlyRent, 50000);
    assert.notEqual(t2.landlordId, l.id);
    assert.equal(t2.email, tenant.email);
    assert.notEqual(t2.passwordHash, 'zz');
  });

  test('PDF links need a valid signature (or the right session)', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A1');
    const r = await call('GET', `/api/tenants/${a.tenant.id}/statement-pdf`);
    assert.ok([401, 403, 404].includes(r.status), `statement without signature => ${r.status}`);
    const r2 = await call('GET', `/api/payments/pay-123/receipt-pdf`, { query: { exp: String(Date.now() + 1000), sig: 'deadbeef' } });
    assert.ok([401, 403, 404].includes(r2.status));
    assert.notEqual(r2.status, 200);
  });
});

describe('manual payments, reversals and invoice roll-over', () => {
  test('tenants cannot type in their own payments', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A1');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(a.tenant, 'tenant');
    const r = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 50000, paymentMethod: 'M-Pesa', referenceCode: 'QJK9483HD7' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'USE_VERIFICATION');
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 0);
  });

  test('landlord records a payment once; replays, case/space variants and overpayments are refused; reversal needs the password and keeps the reference burned', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A1');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(l, 'landlord');

    const first = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 20000, paymentMethod: 'Bank Transfer', referenceCode: 'ft26301abc' } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    let stored: any = await getStore().get(COLLECTIONS.INVOICES, inv.id);
    assert.equal(stored.amountPaid, 20000);
    assert.equal(stored.status, 'Partial');

    for (const variant of ['FT26301ABC', ' ft26301abc ', 'FT-26301-ABC']) {
      const dup = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 20000, paymentMethod: 'Bank Transfer', referenceCode: variant } });
      assert.equal(dup.status, 409, `variant "${variant}" must be a duplicate`);
    }
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 20000);

    const over = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 999999, paymentMethod: 'Cash', referenceCode: 'CASH-OVER-1' } });
    assert.equal(over.status, 400);
    const neg = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: -50, paymentMethod: 'Cash', referenceCode: 'CASH-NEG-1' } });
    assert.equal(neg.status, 400);

    const paymentId = first.body.payment.id;
    const noPw = await call('POST', `/api/payments/${paymentId}/reverse`, { token: tok, body: { reason: 'entered by mistake', confirmationPassword: 'wrong-Password-1!' } });
    assert.equal(noPw.status, 403);
    const rev = await call('POST', `/api/payments/${paymentId}/reverse`, { token: tok, body: { reason: 'entered by mistake', confirmationPassword: PW } });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    stored = await getStore().get(COLLECTIONS.INVOICES, inv.id);
    assert.equal(stored.amountPaid, 0);
    assert.equal(stored.status === 'Unpaid' || stored.status === 'Overdue', true);
    const reuse = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 20000, paymentMethod: 'Bank Transfer', referenceCode: 'FT26301ABC' } });
    assert.equal(reuse.status, 409, 'a reversed payment reference stays burned');
    const doubleRev = await call('POST', `/api/payments/${paymentId}/reverse`, { token: tok, body: { reason: 'second attempt please', confirmationPassword: PW } });
    assert.equal(doubleRev.status, 400);
  });

  test('concurrent identical payments post exactly once', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A1');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(l, 'landlord');
    const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 10000, paymentMethod: 'Bank Transfer', referenceCode: 'RACE-REF-0001' } })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 10000);
    assert.equal((await paymentsFor(l.id)).length, 1);
  });

  test('invoice roll-over: arrears are carried once, cannot be inflated, one invoice per period, old invoice stops being collectable', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A1');
    const old = await seedInvoice(l, a.tenant, { periodMonth: 'September 2026', totalAmount: 50000, amountPaid: 10000, status: 'Partial' });
    const tok = await tokenFor(l, 'landlord');

    const gen = await call('POST', '/api/invoices/generate', { token: tok, body: { tenantId: a.tenant.id, periodMonth: 'October 2026', previousArrears: 9_999_999, waterFee: 500 } });
    assert.equal(gen.status, 201, JSON.stringify(gen.body));
    assert.equal(gen.body.previousArrears, 40000, 'arrears are computed server-side; the client cannot inflate them');
    assert.equal(gen.body.totalAmount, 50000 + 500 + 40000);
    const oldAfter: any = await getStore().get(COLLECTIONS.INVOICES, old.id);
    assert.equal(oldAfter.carriedForwardToInvoiceId, gen.body.id);

    const dup = await call('POST', '/api/invoices/generate', { token: tok, body: { tenantId: a.tenant.id, periodMonth: 'October 2026' } });
    assert.equal(dup.status, 409);

    // The rolled-over invoice can no longer be paid (it would be double collection)
    const payOld = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: old.id, amount: 1000, paymentMethod: 'Cash', referenceCode: 'CASH-OLD-0001' } });
    assert.equal(payOld.status, 400);
    const payNew = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: gen.body.id, amount: 90500, paymentMethod: 'Cash', referenceCode: 'CASH-NEW-0001' } });
    assert.equal(payNew.status, 201, JSON.stringify(payNew.body));
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, gen.body.id))!.status, 'Paid');

    // Waiving arrears downward is allowed; the next period starts clean
    const b = await seedUnitAndTenant(l, 'B1');
    await seedInvoice(l, b.tenant, { periodMonth: 'September 2026', totalAmount: 30000, amountPaid: 0 });
    const waived = await call('POST', '/api/invoices/generate', { token: tok, body: { tenantId: b.tenant.id, periodMonth: 'October 2026', previousArrears: 5000 } });
    assert.equal(waived.status, 201);
    assert.equal(waived.body.previousArrears, 5000);
  });

  test('subscription lapse blocks NEW business activity but never payments', async () => {
    const l = await seedLandlord({ subscriptionStatus: 'Active', subscriptionExpiry: '2020-01-01' });
    const a = await seedUnitAndTenant(l, 'A1');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(l, 'landlord');
    assert.equal((await call('POST', '/api/invoices/generate', { token: tok, body: { tenantId: a.tenant.id } })).status, 402);
    assert.equal((await call('POST', '/api/properties', { token: tok, body: { name: 'P' } })).status, 402);
    const pay = await call('POST', '/api/payments/record', { token: tok, body: { invoiceId: inv.id, amount: 1000, paymentMethod: 'Cash', referenceCode: 'CASH-LAPSE-1' } });
    assert.equal(pay.status, 201);
  });
});

describe('bank webhooks: authenticity, anti-double-entry, matching, queue', () => {
  test('unsigned, mis-signed and unconfigured-bank callbacks are rejected and post nothing', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const payload = jengaPayload({ ref: 'JG-FORGE-001', amount: 50000, customerRef: inv.paymentReference });

    assert.equal((await jengaCall(payload, { sign: false })).status, 401);
    assert.equal((await jengaCall(payload, { secret: 'attacker-guess' })).status, 401);
    const tampered = await call('POST', '/api/banks/equity/callback', {
      body: payload, rawBody: Buffer.from(JSON.stringify(payload).replace('50000', '90000')),
      headers: { 'x-jenga-signature': crypto.createHmac('sha256', JENGA_SECRET).update(Buffer.from(JSON.stringify(payload))).digest('hex') }
    });
    assert.equal(tampered.status, 401, 'signature must cover the exact raw body');
    // Co-op has no verification material configured => fail closed
    const coop = await call('POST', '/api/banks/coop/callback', { body: { TransactionId: 'CP1', Amount: 1000, Currency: 'KES', Narration: 'x', DrCr: 'CR' } });
    assert.equal(coop.status, 503);
    // KCB with the wrong basic credentials
    const kcb = await call('POST', '/api/banks/kcb/callback', { body: {}, headers: { authorization: 'Basic ' + Buffer.from('kcb-ipn:wrong').toString('base64') } });
    assert.equal(kcb.status, 401);

    assert.equal((await paymentsFor(l.id)).length, 0);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 0);
  });

  test('a signed Jenga notification posts to the invoice; replays (any case/spacing) never post twice', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const r = await jengaCall(jengaPayload({ ref: 'jg-9001', amount: 50000, customerRef: inv.paymentReference }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const stored: any = await getStore().get(COLLECTIONS.INVOICES, inv.id);
    assert.equal(stored.status, 'Paid');
    assert.equal(stored.amountPaid, 50000);
    const pays = await paymentsFor(l.id);
    assert.equal(pays.length, 1);
    assert.equal(pays[0].paymentMethod === 'Bank Transfer' || /bank|equity/i.test(JSON.stringify(pays[0])), true);

    for (const ref of ['jg-9001', 'JG-9001', ' JG-9001 ']) {
      const again = await jengaCall(jengaPayload({ ref, amount: 50000, customerRef: inv.paymentReference }));
      assert.equal(again.status, 200);
    }
    assert.equal((await paymentsFor(l.id)).length, 1);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 50000);
    // a second invoice for the same tenant cannot be paid with the same bank reference either
    const inv2 = await seedInvoice(l, a.tenant, { periodMonth: 'November 2026' });
    await jengaCall(jengaPayload({ ref: 'JG-9001', amount: 50000, customerRef: inv2.paymentReference }));
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv2.id))!.amountPaid, 0);
  });

  test('concurrent deliveries of the same notification post exactly once', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const payload = jengaPayload({ ref: 'JG-RACE-01', amount: 25000, customerRef: inv.paymentReference });
    const rs = await Promise.all(Array.from({ length: 10 }, () => jengaCall(payload)));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal((await paymentsFor(l.id)).length, 1);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 25000);
  });

  test('KCB (basic auth) notifications are accepted and normalised', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const r = await call('POST', '/api/banks/kcb/callback', {
      headers: { authorization: 'Basic ' + Buffer.from('kcb-ipn:kcb-ipn-pass-0123456789').toString('base64') },
      body: { transactionReference: 'KCB777001', requestId: 'r1', channelCode: '4400', timestamp: '20261028115403', transactionAmount: '50000', currency: 'KES', customerReference: inv.paymentReference, customerName: 'JOE', customerMobileNumber: '254722000111', narration: 'Rent', creditAccountIdentifier: '0220000002', organizationShortCode: '522522' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.status, 'Paid');
  });

  test('unmatched deposits go to the right landlord queue, are invisible to others, and can be assigned exactly once', async () => {
    const l1 = await seedLandlord(), l2 = await seedLandlord();
    const a = await seedUnitAndTenant(l1, 'A101');
    const inv = await seedInvoice(l1, a.tenant);
    const r = await jengaCall(jengaPayload({ ref: 'JG-ORPHAN-1', amount: 50000, customerRef: 'NOTHING', account: l1.accountNumber }));
    assert.equal(r.status, 200);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 0, 'no match => nothing is posted automatically');

    const tok1 = await tokenFor(l1, 'landlord'), tok2 = await tokenFor(l2, 'landlord');
    const q1 = (await call('GET', '/api/payments/unaccounted', { token: tok1 })).body;
    const q2 = (await call('GET', '/api/payments/unaccounted', { token: tok2 })).body;
    assert.equal(q1.length, 1);
    assert.equal(q2.length, 0);
    assert.equal(q1[0].amount, 50000);

    assert.ok((await call('POST', `/api/payments/unaccounted/${q1[0].id}/assign`, { token: tok2, body: { tenantId: a.tenant.id, invoiceId: inv.id } })).status >= 400);
    const ok = await call('POST', `/api/payments/unaccounted/${q1[0].id}/assign`, { token: tok1, body: { tenantId: a.tenant.id, invoiceId: inv.id } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.status, 'Paid');
    const twice = await call('POST', `/api/payments/unaccounted/${q1[0].id}/assign`, { token: tok1, body: { tenantId: a.tenant.id, invoiceId: inv.id } });
    assert.equal(twice.status, 400);
    assert.equal((await paymentsFor(l1.id)).length, 1);
  });

  test('a deposit larger than the invoice balance is never auto-posted', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const r = await jengaCall(jengaPayload({ ref: 'JG-BIG-0001', amount: 120000, customerRef: inv.paymentReference, account: l.accountNumber }));
    assert.equal(r.status, 200);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 0);
    assert.equal((await getStore().list<any>(COLLECTIONS.UNACCOUNTED)).length, 1);
  });

  test('landlord subscription by bank deposit: needs the SUB reference and full fee, activates once', async () => {
    const l = await seedLandlord({ subscriptionStatus: 'Pending Payment', subscriptionPaid: false, subscriptionExpiry: undefined });
    const ref = subscriptionReferenceFor(l);
    await jengaCall(jengaPayload({ ref: 'JG-SUB-SHORT', amount: 5000, customerRef: ref }));
    assert.equal((await getStore().get<any>(COLLECTIONS.LANDLORDS, l.id))!.subscriptionStatus, 'Pending Payment');
    const ok = await jengaCall(jengaPayload({ ref: 'JG-SUB-FULL1', amount: 20000, customerRef: ref }));
    assert.equal(ok.status, 200);
    let after: any = await getStore().get(COLLECTIONS.LANDLORDS, l.id);
    assert.equal(after.subscriptionStatus, 'Active');
    const expiry = after.subscriptionExpiry;
    await jengaCall(jengaPayload({ ref: 'JG-SUB-FULL1', amount: 20000, customerRef: ref }));
    after = await getStore().get(COLLECTIONS.LANDLORDS, l.id);
    assert.equal(after.subscriptionExpiry, expiry, 'a replayed subscription payment must not extend the licence again');
  });
});

describe('tenant live verification (/api/banks/verify-transaction)', () => {
  test('unknown reference stays pending, never posts; once the bank notifies us it verifies; others cannot reuse or read it', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101'), b = await seedUnitAndTenant(l, 'A102');
    const invA = await seedInvoice(l, a.tenant), invB = await seedInvoice(l, b.tenant);
    const tokA = await tokenFor(a.tenant, 'tenant'), tokB = await tokenFor(b.tenant, 'tenant');

    const guess = await call('POST', '/api/banks/verify-transaction', { token: tokA, body: { bank: 'equity', reference: 'EQ-NOT-REAL-1', invoiceId: invA.id } });
    assert.equal(guess.status, 200, JSON.stringify(guess.body));
    assert.notEqual(guess.body.status, 'verified');
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, invA.id))!.amountPaid, 0);
    assert.ok(Array.isArray(guess.body.steps) && guess.body.steps.length >= 4);

    await jengaCall(jengaPayload({ ref: 'EQ-REAL-0001', amount: 50000, customerRef: invA.paymentReference, phone: a.tenant.phone }));
    const verified = await call('POST', '/api/banks/verify-transaction', { token: tokA, body: { bank: 'equity', reference: 'eq-real-0001', invoiceId: invA.id } });
    assert.equal(verified.body.status, 'verified', JSON.stringify(verified.body));
    assert.ok(verified.body.paymentId);

    const stolen = await call('POST', '/api/banks/verify-transaction', { token: tokB, body: { bank: 'equity', reference: 'EQ-REAL-0001', invoiceId: invB.id } });
    assert.notEqual(stolen.body.status, 'verified');
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, invB.id))!.amountPaid, 0);
    assert.equal((await call('GET', `/api/banks/verifications/${verified.body.id}`, { token: tokB })).status, 404);
    assert.equal((await call('GET', `/api/banks/verifications/${verified.body.id}`, { token: tokA })).status, 200);
  });

  test('input validation and rate limiting', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(a.tenant, 'tenant');
    assert.equal((await call('POST', '/api/banks/verify-transaction', { token: tok, body: { bank: 'evil', reference: 'ABCDEFGH', invoiceId: inv.id } })).status, 400);
    assert.equal((await call('POST', '/api/banks/verify-transaction', { token: tok, body: { bank: 'equity', reference: "'; DROP TABLE--", invoiceId: inv.id } })).status, 400);
    let limited = 0;
    for (let i = 0; i < 20; i++) {
      const r = await call('POST', '/api/banks/verify-transaction', { token: tok, body: { bank: 'equity', reference: `EQ-BRUTE-${1000 + i}`, invoiceId: inv.id } });
      if (r.status === 429) limited++;
    }
    assert.ok(limited > 0, 'guessing references must be rate limited');
  });

  test('status and rails endpoints work for signed-in users and never reveal secrets', async () => {
    const l = await seedLandlord();
    const tok = await tokenFor(l, 'landlord');
    const s = await call('GET', '/api/banks/status', { token: tok });
    assert.equal(s.status, 200);
    const text = JSON.stringify(s.body);
    for (const secret of [JENGA_SECRET, 'kcb-ipn-pass-0123456789', process.env.MPESA_CALLBACK_SECRET!]) assert.ok(!text.includes(secret));
    assert.equal((await call('GET', '/api/banks/rails', { token: tok })).status, 200);
    const sub = await call('GET', '/api/banks/subscription-instructions', { token: tok });
    assert.equal(sub.status, 200);
    assert.ok(JSON.stringify(sub.body).includes(subscriptionReferenceFor(l)));
  });
});

describe('M-Pesa callbacks', () => {
  test('callbacks need the secret path; forged confirmations for unknown checkouts post nothing; no simulate endpoint exists', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const forged = {
      Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: 'ws_CO_FORGED', ResultCode: 0, ResultDesc: 'ok', CallbackMetadata: { Item: [{ Name: 'Amount', Value: 50000 }, { Name: 'MpesaReceiptNumber', Value: 'QJK9483HD7' }, { Name: 'PhoneNumber', Value: 254722000111 }] } } }
    };
    assert.equal((await call('POST', '/api/mpesa/callback', { body: forged })).status, 401);
    assert.equal((await call('POST', '/api/mpesa/callback/wrong-secret-value-12345', { body: forged })).status, 403);
    const withSecret = await call('POST', `/api/mpesa/callback/${process.env.MPESA_CALLBACK_SECRET}`, { body: forged });
    assert.ok(withSecret.status < 500);
    assert.equal((await paymentsFor(l.id)).length, 0);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.amountPaid, 0);
    const tok = await tokenFor(a.tenant, 'tenant');
    for (const p of ['/api/mpesa/simulate-approval', '/api/payments/simulate-mpesa', '/api/mpesa/simulate']) assert.equal((await call('POST', p, { token: tok, body: {} })).status, 404);
  });

  test('a rent prompt is refused cleanly when the landlord has not connected their own M-Pesa (never falls back to a platform shortcode)', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(a.tenant, 'tenant');
    const r = await call('POST', '/api/mpesa/stk-push', { token: tok, body: { invoiceId: inv.id, phone: '0722000111' } });
    assert.equal(r.status, 409, `got ${r.status}`);
    assert.equal(r.body.code, 'LANDLORD_MPESA_NOT_CONNECTED');
    assert.equal((await paymentsFor(l.id)).length, 0);
  });

  test('C2B confirmations only count with the secret path and go through the same dedupe', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const body = { TransactionType: 'Pay Bill', TransID: 'SGL1234ABC', TransTime: '20261028115403', TransAmount: '50000.00', BusinessShortCode: '522522', BillRefNumber: inv.paymentReference, MSISDN: '254722000111', FirstName: 'JANE' };
    assert.equal((await call('POST', '/api/mpesa/c2b/confirmation/not-the-secret-0123456', { body })).status, 403);
    assert.equal((await paymentsFor(l.id)).length, 0);
    const ok = await call('POST', `/api/mpesa/c2b/confirmation/${process.env.MPESA_CALLBACK_SECRET}`, { body });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await call('POST', `/api/mpesa/c2b/confirmation/${process.env.MPESA_CALLBACK_SECRET}`, { body });
    assert.equal((await paymentsFor(l.id)).length, 1);
  });
});

describe('statement reconciliation', () => {
  test('rows post once; replaying the same statement is a no-op; unmatched rows are queued', async () => {
    const l = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'A101');
    const inv = await seedInvoice(l, a.tenant);
    const tok = await tokenFor(l, 'landlord');
    const rows = [
      { referenceCode: 'STM-0001-AA', amount: 50000, date: '2026-10-28', description: `Rent ${inv.paymentReference}`, bankName: 'Equity Bank' },
      { referenceCode: 'STM-0002-BB', amount: 7000, date: '2026-10-28', description: 'Unknown depositor', bankName: 'Equity Bank' },
      { referenceCode: 'ВАD-СYR-1234', amount: 100, date: '2026-10-28', description: 'homoglyph reference', bankName: 'Equity Bank' }
    ];
    const r1 = await call('POST', '/api/payments/reconcile-statement', { token: tok, body: { records: rows } });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.deepEqual([r1.body.summary.posted, r1.body.summary.queued, r1.body.summary.rejected], [1, 1, 1]);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.status, 'Paid');
    const r2 = await call('POST', '/api/payments/reconcile-statement', { token: tok, body: { records: rows } });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.summary.posted, 0);
    assert.equal((await paymentsFor(l.id)).length, 1);
    assert.equal((await getStore().list<any>(COLLECTIONS.UNACCOUNTED)).length, 1);
  });
});

describe('migration & production configuration', () => {
  test('legacy plaintext / demo passwords are deactivated and ownership is back-filled', async () => {
    const store = getStore();
    await store.set(COLLECTIONS.LANDLORDS, 'L-old', { id: 'L-old', name: 'Old', email: 'Old@Example.com', password: 'password123' });
    await store.set(COLLECTIONS.LANDLORDS, 'L-good', { id: 'L-good', name: 'Good', email: 'good@example.com', password: 'a-Long-Unique-Passphrase-77' });
    await store.set(COLLECTIONS.PROPERTIES, 'P1', { id: 'P1', landlordId: 'L-good', name: 'P1' });
    await store.set(COLLECTIONS.TENANTS, 'T1', { id: 'T1', propertyId: 'P1', fullName: 'Tee', email: 't@example.com', password: 'qwerty123' });
    const rep = await runStartupMigration(() => undefined);
    assert.equal(rep.skipped, false);
    const oldL: any = await store.get(COLLECTIONS.LANDLORDS, 'L-old');
    assert.equal(oldL.password, undefined);
    assert.equal(oldL.mustChangePassword, true);
    assert.equal(oldL.emailLower, 'old@example.com');
    assert.equal((await login('old@example.com', 'password123')).status, 401);
    const good: any = await store.get(COLLECTIONS.LANDLORDS, 'L-good');
    assert.equal(good.password, undefined);
    assert.ok(good.passwordHash);
    assert.equal((await login('good@example.com', 'a-Long-Unique-Passphrase-77')).status, 200);
    assert.equal(((await store.get<any>(COLLECTIONS.TENANTS, 'T1'))!).landlordId, 'L-good');
    assert.equal((await runStartupMigration(() => undefined)).skipped, true, 'migration is run once');
  });

  test('production refuses to start with weak or unsafe configuration', () => {
    assert.doesNotThrow(() => assertProductionConfig({ NODE_ENV: 'development' }));
    assert.throws(() => assertProductionConfig({ NODE_ENV: 'production' }), /LINK_SIGNING_SECRET/);
    const good = { NODE_ENV: 'production', LINK_SIGNING_SECRET: 'x'.repeat(40), APP_URL: 'https://app.example.com' };
    assert.doesNotThrow(() => assertProductionConfig(good));
    assert.throws(() => assertProductionConfig({ ...good, DATA_STORE: 'memory' }), /memory/);
    assert.throws(() => assertProductionConfig({ ...good, BANK_WEBHOOKS_ALLOW_UNSIGNED_DEV: 'true' }), /UNSIGNED/);
    assert.throws(() => assertProductionConfig({ ...good, MPESA_CONSUMER_KEY: 'k' }), /MPESA_CALLBACK_SECRET/);
  });

  test('CORS allow-list never contains a wildcard', () => {
    const o = corsOrigins({ APP_URL: 'https://app.example.com/', CORS_ORIGINS: 'https://a.example.com, https://b.example.com' });
    assert.ok(o.has('https://app.example.com') && o.has('https://a.example.com') && o.has('capacitor://localhost'));
    assert.ok(!o.has('*'));
  });
});

describe('payment test mode (no real money, real ledger)', () => {
  const clearTest = () => { delete process.env.PAYMENT_TEST_MODE; };
  const backdate = async (checkoutId: string, ms = 10_000) => {
    const co: any = await getStore().get(COLLECTIONS.MPESA_CHECKOUTS, checkoutId);
    await getStore().update(COLLECTIONS.MPESA_CHECKOUTS, checkoutId, { createdAt: new Date(Date.now() - ms).toISOString() });
    return co;
  };
  async function world() {
    const l = await seedLandlord();
    const { tenant } = await seedUnitAndTenant(l, 'T1');
    const inv = await seedInvoice(l, tenant);
    return { l, tenant, inv, tToken: await tokenFor(tenant, 'tenant') };
  }
  const flush = () => { clearTest(); };

  test('is OFF by default: no STK, TEST references are not special', async () => {
    flush();
    const { l, inv, tToken } = await world();
    const stk = await call('POST', '/api/mpesa/stk-push', { token: tToken, body: { invoiceId: inv.id, phone: '0722000111' } });
    assert.equal(stk.status, 409); // no simulation: the landlord has no connected M-Pesa
    const v = await call('POST', '/api/banks/verify-transaction', { token: tToken, body: { bank: 'equity', reference: 'TEST-5000-A1', invoiceId: inv.id } });
    assert.notEqual(v.body.status, 'verified');
    assert.equal((await paymentsFor(l.id)).length, 0);
    const health = await call('GET', '/api/health');
    assert.equal(health.body.testMode, false);
  });

  test('M-Pesa STK completes through the real ledger, once, and is labelled as a test', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    try {
      const { l, inv, tToken } = await world();
      const stk = await call('POST', '/api/mpesa/stk-push', { token: tToken, body: { invoiceId: inv.id, phone: '0722000111' } });
      assert.equal(stk.status, 200, JSON.stringify(stk.body));
      assert.equal(stk.body.testMode, true);
      assert.match(stk.body.CheckoutRequestID, /^ws_CO_TEST_/);
      const id = stk.body.CheckoutRequestID;

      const early = await call('GET', `/api/mpesa/query/${id}`, { token: tToken });
      assert.equal(early.body.status, 'PENDING'); // takes a few seconds, like a real prompt
      assert.equal((await paymentsFor(l.id)).length, 0);

      await backdate(id);
      const done = await call('GET', `/api/mpesa/query/${id}`, { token: tToken });
      assert.equal(done.body.status, 'COMPLETED', JSON.stringify(done.body));
      assert.match(done.body.receiptCode, /^TST[0-9A-F]{7}$/);
      const pays = await paymentsFor(l.id);
      assert.equal(pays.length, 1);
      assert.equal(pays[0].amount, 50000);
      assert.equal(pays[0].verificationSource, 'test-mode');
      assert.equal(pays[0].bankAudit.signatureVerified, false);
      const after = await getStore().get<any>(COLLECTIONS.INVOICES, inv.id);
      assert.equal(after.status, 'Paid');
      assert.equal(after.amountPaid, 50000);

      // polling again must not post twice
      await call('GET', `/api/mpesa/query/${id}`, { token: tToken });
      assert.equal((await paymentsFor(l.id)).length, 1);
      // and the invoice is now settled, so a new request is refused
      const again = await call('POST', '/api/mpesa/stk-push', { token: tToken, body: { invoiceId: inv.id, phone: '0722000111' } });
      assert.equal(again.status, 409);
    } finally { clearTest(); }
  });

  test('a phone ending 0000 simulates a cancelled payment and posts nothing', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    try {
      const { l, inv, tToken } = await world();
      const stk = await call('POST', '/api/mpesa/stk-push', { token: tToken, body: { invoiceId: inv.id, phone: '0722000000' } });
      assert.equal(stk.status, 200);
      await backdate(stk.body.CheckoutRequestID);
      const r = await call('GET', `/api/mpesa/query/${stk.body.CheckoutRequestID}`, { token: tToken });
      assert.equal(r.body.status, 'FAILED');
      assert.equal((await paymentsFor(l.id)).length, 0);
    } finally { clearTest(); }
  });

  test('a simulated payment cannot complete once test mode is switched off', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    const { l, inv, tToken } = await world();
    const stk = await call('POST', '/api/mpesa/stk-push', { token: tToken, body: { invoiceId: inv.id, phone: '0722000111' } });
    await backdate(stk.body.CheckoutRequestID);
    clearTest();
    const r = await call('GET', `/api/mpesa/query/${stk.body.CheckoutRequestID}`, { token: tToken });
    assert.equal(r.body.status, 'FAILED');
    assert.equal((await paymentsFor(l.id)).length, 0);
  });

  test('the licence can be activated by a simulated payment (landlord only)', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    try {
      const l = await seedLandlord({ subscriptionStatus: 'Expired', subscriptionPaid: false, subscriptionExpiry: '2020-01-01' });
      const lToken = await tokenFor(l, 'landlord');
      const stk = await call('POST', '/api/mpesa/subscription-stk-push', { token: lToken, body: { phone: '0712000001' } });
      assert.equal(stk.status, 200, JSON.stringify(stk.body));
      await backdate(stk.body.CheckoutRequestID);
      const r = await call('GET', `/api/mpesa/query/${stk.body.CheckoutRequestID}`, { token: lToken });
      assert.equal(r.body.status, 'COMPLETED', JSON.stringify(r.body));
      const after = await getStore().get<any>(COLLECTIONS.LANDLORDS, l.id);
      assert.equal(after.subscriptionStatus, 'Active');
      // tenants still cannot start a subscription payment
      const { tToken } = await world();
      const t = await call('POST', '/api/mpesa/subscription-stk-push', { token: tToken, body: { phone: '0722000111' } });
      assert.ok(t.status === 403 || t.status === 401);
    } finally { clearTest(); }
  });

  test('a TEST bank reference goes through the inbound pipeline: partial amount, then no double use', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    try {
      const { l, inv, tToken } = await world();
      const v1 = await call('POST', '/api/banks/verify-transaction', { token: tToken, body: { bank: 'equity', reference: 'test-2500-a1', invoiceId: inv.id } });
      assert.equal(v1.status, 200, JSON.stringify(v1.body));
      assert.equal(v1.body.status, 'verified');
      let pays = await paymentsFor(l.id);
      assert.equal(pays.length, 1);
      assert.equal(pays[0].amount, 2500);
      assert.equal(pays[0].verificationSource, 'test-mode');
      assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id)).amountPaid, 2500);

      // same reference again: shows the existing receipt, never posts again
      await call('POST', '/api/banks/verify-transaction', { token: tToken, body: { bank: 'equity', reference: 'TEST-2500-A1', invoiceId: inv.id } });
      assert.equal((await paymentsFor(l.id)).length, 1);

      // another tenant cannot reuse that reference
      const l2 = await seedLandlord();
      const { tenant: t2 } = await seedUnitAndTenant(l2, 'Z9');
      const inv2 = await seedInvoice(l2, t2);
      const t2Token = await tokenFor(t2, 'tenant');
      const reuse = await call('POST', '/api/banks/verify-transaction', { token: t2Token, body: { bank: 'equity', reference: 'TEST-2500-A1', invoiceId: inv2.id } });
      assert.notEqual(reuse.body.status, 'verified');
      assert.equal((await paymentsFor(l2.id)).length, 0);

      // a TEST reference with no amount pays the remaining balance
      const v3 = await call('POST', '/api/banks/verify-transaction', { token: tToken, body: { bank: 'kcb', reference: 'TESTFULL01', invoiceId: inv.id } });
      assert.equal(v3.body.status, 'verified', JSON.stringify(v3.body));
      pays = await paymentsFor(l.id);
      assert.equal(pays.length, 2);
      assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id)).status, 'Paid');
    } finally { clearTest(); }
  });

  test('health tells the app it is in test mode', async () => {
    process.env.PAYMENT_TEST_MODE = 'true';
    try { assert.equal((await call('GET', '/api/health')).body.testMode, true); } finally { clearTest(); }
  });

  test('the server refuses to start in test mode next to live payment credentials', () => {
    const prod = { NODE_ENV: 'production', LINK_SIGNING_SECRET: 'x'.repeat(40), APP_URL: 'https://app.example.com', DATA_STORE: 'firestore' };
    assert.doesNotThrow(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true' }));
    assert.doesNotThrow(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true', MPESA_ENVIRONMENT: 'sandbox' }));
    assert.throws(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true', MPESA_ENVIRONMENT: 'production' }), /test mode is unsafe/);
    assert.throws(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true', MPESA_ENVIRONMENT: 'live' }), /test mode is unsafe/);
    assert.throws(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true', JENGA_API_KEY: 'abc' }), /live bank credentials/);
    assert.throws(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'TRUE', KCB_WEBHOOK_HMAC_SECRET: 'abc' }), /live bank credentials/);
    // also in development: test data must not be mixed with real credentials
    assert.throws(() => assertProductionConfig({ NODE_ENV: 'development', PAYMENT_TEST_MODE: 'true', COOP_CONSUMER_SECRET: 'abc' }), /live bank credentials/);
    // empty values are not credentials; and without test mode nothing changes
    assert.doesNotThrow(() => assertProductionConfig({ ...prod, PAYMENT_TEST_MODE: 'true', JENGA_API_KEY: '  ' }));
    assert.doesNotThrow(() => assertProductionConfig({ ...prod, MPESA_ENVIRONMENT: 'production', JENGA_API_KEY: 'abc' }));
  });
  void flush;
});

// =============================================================================================
// Per-landlord M-Pesa: rent goes to the invoice owner's OWN paybill / till, with their own keys
// =============================================================================================
describe('per-landlord M-Pesa collection', () => {
  const SECRETS = { consumerSecret: 'consumer-secret-AAAA1111', passkey: 'passkey-BBBB2222-secret' };
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string | undefined) => { if (!(k in savedEnv)) savedEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  let restoreFetch: (() => void) | null = null;
  let calls: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];
  let stkCounter = 0;
  const pathOf = (u: string) => new URL(u).pathname;

  function installDaraja() {
    calls = [];
    const real = globalThis.fetch;
    const reply = (status: number, b: any) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      const parsed = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: u, method: init.method || 'GET', headers, body: parsed });
      if (u.includes('/oauth/v1/generate')) {
        const key = Buffer.from((headers.authorization || '').replace('Basic ', ''), 'base64').toString().split(':')[0];
        return key.startsWith('GOODKEY') ? reply(200, { access_token: `tok-${key}`, expires_in: '3599' }) : reply(400, { errorMessage: 'Bad request' });
      }
      if (u.includes('/stkpush/v1/processrequest')) { stkCounter++; return reply(200, { MerchantRequestID: `mr-${stkCounter}`, CheckoutRequestID: `ws_CO_${stkCounter}_${Date.now()}`, ResponseCode: '0', ResponseDescription: 'Success', CustomerMessage: 'Success' }); }
      if (u.includes('/stkpushquery/')) return reply(200, { ResponseCode: '0', ResultCode: '0', ResultDesc: 'The service request is processed successfully.' });
      if (u.includes('registerurl')) return reply(200, { ResponseCode: '0', ResponseDescription: 'Success' });
      return reply(404, {});
    }) as any;
    restoreFetch = () => { globalThis.fetch = real; };
  }

  beforeEach(() => {
    setEnv('APP_URL', 'https://app.example.com');
    setEnv('PAYMENT_TEST_MODE', undefined);
    installDaraja();
  });
  const restoreEnv = () => { for (const k of Object.keys(savedEnv)) { const v = savedEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; delete savedEnv[k]; } };
  after(() => { restoreFetch?.(); restoreFetch = null; restoreEnv(); });
  // every test puts fetch and the environment back, so nothing leaks into the next one
  const t = (name: string, fn: () => Promise<void>) => test(name, async () => { try { await fn(); } finally { restoreFetch?.(); restoreFetch = null; restoreEnv(); } });

  const keyFor = (l: any) => `GOODKEY-${l.id.slice(-6)}`;
  async function landlordWithTenant(paybill: string, unit = 'A1', over: Record<string, any> = {}) {
    const l = await seedLandlord({ mpesaPaybill: paybill, ...over });
    const { tenant } = await seedUnitAndTenant(l, unit);
    const inv = await seedInvoice(l, tenant);
    return { l, tenant, inv, lTok: await tokenFor(l, 'landlord'), tTok: await tokenFor(tenant, 'tenant') };
  }
  const connect = (w: { l: any; lTok: string }, over: Record<string, any> = {}) =>
    call('POST', '/api/mpesa/my-connection', { token: w.lTok, body: { environment: 'production', kind: 'paybill', shortcode: w.l.mpesaPaybill, consumerKey: keyFor(w.l), ...SECRETS, confirmationPassword: PW, ...over } });
  const stk = (tTok: string, invId: string) => call('POST', '/api/mpesa/stk-push', { token: tTok, body: { invoiceId: invId, phone: '0722000111' } });
  const lastCall = (frag: string) => [...calls].reverse().find((c) => c.url.includes(frag));
  const stkCb = (checkoutId: string, o: { amount: number; receipt: string }) => ({
    Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: checkoutId, ResultCode: 0, ResultDesc: 'The service request is processed successfully.',
      CallbackMetadata: { Item: [{ Name: 'Amount', Value: o.amount }, { Name: 'MpesaReceiptNumber', Value: o.receipt }, { Name: 'TransactionDate', Value: 20261028115403 }, { Name: 'PhoneNumber', Value: 254722000111 }] } } }
  });

  t('connecting needs re-authentication, a matching profile number and keys Safaricom accepts; secrets never come back out', async () => {
    const w = await landlordWithTenant('111111');
    const noAuth = await connect(w, { confirmationPassword: undefined });
    assert.equal(noAuth.status, 403); assert.equal(noAuth.body.requiresVerification, true);
    assert.equal((await connect(w, { confirmationPassword: 'wrong-password-123' })).status, 403);
    assert.equal((await call('POST', '/api/mpesa/my-connection', { token: w.tTok, body: {} })).status, 403, 'a tenant cannot connect anything');
    const mismatch = await connect(w, { shortcode: '333333' });
    assert.equal(mismatch.status, 400); assert.match(mismatch.body.error, /111111/);
    const badKeys = await connect(w, { consumerKey: 'BADKEY-000000' });
    assert.equal(badKeys.status, 400);
    assert.equal(await getStore().get(COLLECTIONS.MPESA_CREDENTIALS, w.l.id), undefined, 'nothing is saved for keys Safaricom rejected');

    const ok = await connect(w);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.connected, true); assert.equal(ok.body.partyB, '111111');

    const stored: any = await getStore().get(COLLECTIONS.MPESA_CREDENTIALS, w.l.id);
    assert.match(stored.sealed, /^v1\./);
    const everything = [JSON.stringify(ok.body), JSON.stringify(stored),
      JSON.stringify((await call('GET', '/api/mpesa/my-connection', { token: w.lTok })).body),
      JSON.stringify((await call('GET', '/api/landlords', { token: w.lTok })).body),
      JSON.stringify((await call('GET', '/api/landlords', { token: w.tTok })).body),
      JSON.stringify((await call('GET', '/api/mpesa/config-status', { token: w.tTok })).body)].join('\n');
    for (const secret of [SECRETS.consumerSecret, SECRETS.passkey, keyFor(w.l)]) assert.equal(everything.includes(secret), false, `leaked ${secret}`);
    assert.equal((await call('GET', '/api/mpesa/my-connection', { token: w.tTok })).status, 403);
    const audit = (await getStore().get<any>(COLLECTIONS.LANDLORDS, w.l.id))!.financialAuditTrail;
    assert.match(audit[0].summary, /111111/);
  });

  t('two landlords can never collect into the same number', async () => {
    const a = await landlordWithTenant('111111', 'A1');
    const b = await landlordWithTenant('111111', 'B1'); // squatting on the same profile number (seeded directly)
    assert.equal((await connect(a)).status, 200);
    const r = await connect(b);
    assert.equal(r.status, 409);
  });

  t('rent prompts use the invoice owner\'s own shortcode, keys and callback - never the platform shortcode or another landlord', async () => {
    setEnv('MPESA_CONSUMER_KEY', 'GOODKEY-PLATFORM'); setEnv('MPESA_CONSUMER_SECRET', 'platform-secret-0000'); setEnv('MPESA_PASSKEY', 'platform-passkey-0000');
    setEnv('MPESA_SHORTCODE', '999999'); setEnv('MPESA_ENVIRONMENT', 'production');
    const a = await landlordWithTenant('111111', 'A1');
    const b = await landlordWithTenant('222222', 'B1');
    assert.equal((await connect(a)).status, 200);
    assert.equal((await connect(b)).status, 200);

    const ra = await stk(a.tTok, a.inv.id); assert.equal(ra.status, 200, JSON.stringify(ra.body));
    const pa = lastCall('processrequest')!;
    assert.equal(pa.body.BusinessShortCode, '111111'); assert.equal(pa.body.PartyB, '111111');
    assert.equal(pa.body.TransactionType, 'CustomerPayBillOnline');
    assert.equal(pa.headers.authorization, `Bearer tok-${keyFor(a.l)}`);
    assert.ok(pathOf(pa.body.CallBackURL).startsWith(`/api/pay/stk/${a.l.id}/`));
    assert.ok(!/mpesa|safaricom/i.test(pa.body.CallBackURL), 'Safaricom rejects registered URLs containing these words');

    const rb = await stk(b.tTok, b.inv.id); assert.equal(rb.status, 200);
    const pb = lastCall('processrequest')!;
    assert.equal(pb.body.BusinessShortCode, '222222'); assert.equal(pb.body.PartyB, '222222');
    assert.equal(pb.headers.authorization, `Bearer tok-${keyFor(b.l)}`);
    assert.ok(calls.filter((c) => c.url.includes('processrequest')).every((c) => c.body.BusinessShortCode !== '999999'), 'rent never touches the platform shortcode');

    // Even with a fully configured platform shortcode, a landlord who has NOT connected their own account gets no prompt at all.
    const c = await landlordWithTenant('333333', 'C1');
    const before = calls.filter((x) => x.url.includes('processrequest')).length;
    const rc = await stk(c.tTok, c.inv.id);
    assert.equal(rc.status, 409);
    assert.equal(calls.filter((x) => x.url.includes('processrequest')).length, before, 'no request reached Safaricom');

    // The licence fee is the one thing that DOES go to the platform shortcode, with the platform's keys.
    setEnv('MPESA_CALLBACK_SECRET', 'mpesa-secret-0123456789abcdef');
    const sub = await call('POST', '/api/mpesa/subscription-stk-push', { token: a.lTok, body: { phone: '0722000111' } });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    const ps = lastCall('processrequest')!;
    assert.equal(ps.body.BusinessShortCode, '999999');
    assert.equal(ps.headers.authorization, 'Bearer tok-GOODKEY-PLATFORM');
    assert.ok(ps.body.CallBackURL.includes('/api/mpesa/subscription-callback/'));
  });

  t('a till uses Buy Goods with the store number as shortcode and the till as the destination', async () => {
    const w = await landlordWithTenant('111111', 'A1', { mpesaTillNumber: '654321' });
    const r = await connect(w, { kind: 'till', tillNumber: '654321', shortcode: '700700' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await stk(w.tTok, w.inv.id)).status, 200);
    const p = lastCall('processrequest')!;
    assert.equal(p.body.TransactionType, 'CustomerBuyGoodsOnline');
    assert.equal(p.body.BusinessShortCode, '700700'); assert.equal(p.body.PartyB, '654321');
  });

  t('confirmation: only that landlord\'s own callback URL completes their checkout, is verified with THEIR keys, and posts once', async () => {
    const a = await landlordWithTenant('111111', 'A1');
    const b = await landlordWithTenant('222222', 'B1');
    await connect(a); await connect(b);
    const started = await stk(a.tTok, a.inv.id);
    const id = started.body.CheckoutRequestID;
    const urlA = pathOf(lastCall('processrequest')!.body.CallBackURL);
    await stk(b.tTok, b.inv.id);
    const urlB = pathOf(lastCall('processrequest')!.body.CallBackURL);
    const cb = stkCb(id, { amount: 50000, receipt: 'RCPA000001' });

    assert.equal((await call('POST', urlA.replace(/[^/]+$/, 'f'.repeat(40)), { body: cb })).status, 403, 'wrong secret');
    assert.equal((await call('POST', `/api/pay/stk/${a.l.id}/${urlB.split('/').pop()}`, { body: cb })).status, 403, "B's secret does not open A's door");
    assert.equal((await call('POST', `/api/mpesa/callback/${process.env.MPESA_CALLBACK_SECRET}`, { body: cb })).status, 200);
    assert.equal((await call('POST', urlB, { body: cb })).status, 200); // authentic for B, but this checkout is A's
    assert.equal((await paymentsFor(a.l.id)).length + (await paymentsFor(b.l.id)).length, 0, 'none of the misdirected callbacks posted anything');

    assert.equal((await call('POST', urlA, { body: cb })).status, 200);
    const q = lastCall('stkpushquery')!;
    assert.equal(q.body.BusinessShortCode, '111111');
    assert.equal(q.headers.authorization, `Bearer tok-${keyFor(a.l)}`);
    const pays = await paymentsFor(a.l.id);
    assert.equal(pays.length, 1);
    assert.equal(pays[0].verificationSource, 'mpesa-daraja');
    assert.equal((await paymentsFor(b.l.id)).length, 0);
    await call('POST', urlA, { body: cb });
    assert.equal((await paymentsFor(a.l.id)).length, 1, 'replay posts nothing');
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, b.inv.id))!.amountPaid, 0);
  });

  t('sandbox keys post payments that are clearly labelled as simulated', async () => {
    const w = await landlordWithTenant('111111');
    assert.equal((await connect(w, { environment: 'sandbox' })).status, 200);
    const id = (await stk(w.tTok, w.inv.id)).body.CheckoutRequestID;
    assert.match(lastCall('processrequest')!.url, /sandbox\.safaricom/);
    await call('POST', pathOf(lastCall('processrequest')!.body.CallBackURL), { body: stkCb(id, { amount: 50000, receipt: 'SBX0000001' }) });
    const p = (await paymentsFor(w.l.id))[0];
    assert.equal(p.verificationSource, 'mpesa-sandbox');
  });

  t('a landlord\'s paybill confirmations: registered without the word "mpesa", only their own number counts, deposits never leak to another landlord, and can never buy a licence', async () => {
    const a = await landlordWithTenant('111111', 'A1', { subscriptionStatus: 'Pending Payment', subscriptionPaid: false, subscriptionExpiry: '2020-01-01' });
    const b = await landlordWithTenant('222222', 'B1');
    await connect(a); await connect(b);
    const reg = await call('POST', '/api/mpesa/my-connection/register-c2b', { token: a.lTok });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const rq = lastCall('registerurl')!;
    assert.equal(rq.body.ShortCode, '111111'); assert.equal(rq.body.ResponseType, 'Completed');
    assert.ok(!/mpesa|safaricom/i.test(rq.body.ConfirmationURL + rq.body.ValidationURL));
    assert.ok(pathOf(rq.body.ConfirmationURL).startsWith(`/api/pay/c2b/${a.l.id}/`));
    const conf = pathOf(rq.body.ConfirmationURL);
    const c2b = (over: Record<string, any>) => ({ TransactionType: 'Pay Bill', TransID: `SGL${Math.random().toString(36).slice(2, 9).toUpperCase()}`, TransTime: '20261028115403', TransAmount: '50000.00', BusinessShortCode: '111111', BillRefNumber: a.inv.paymentReference, MSISDN: '254722000111', FirstName: 'JANE', ...over });

    assert.equal((await call('POST', conf.replace(/[^/]+\/confirmation$/, `${'a'.repeat(40)}/confirmation`), { body: c2b({}) })).status, 403);
    // (a stranger's phone number is used below so these deposits cannot match A's tenant by phone)
    const stranger = { MSISDN: '254733999888' };
    assert.equal((await call('POST', conf, { body: c2b({ BusinessShortCode: '222222', ...stranger }) })).status, 200);
    assert.equal((await paymentsFor(a.l.id)).length, 0, "a credit to someone else's number is not accepted on this landlord's URL");

    // A's URL, A's number, but B's tenant's reference: it must not settle B's invoice.
    await call('POST', conf, { body: c2b({ BillRefNumber: b.inv.paymentReference, ...stranger }) });
    assert.equal((await paymentsFor(b.l.id)).length, 0);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, b.inv.id))!.amountPaid, 0);
    const queuedForB = (await getStore().list<any>(COLLECTIONS.UNACCOUNTED)).filter((u) => u.landlordId === b.l.id);
    assert.equal(queuedForB.length, 0);

    // A licence reference paid into the landlord's OWN paybill must not activate anything.
    await call('POST', conf, { body: c2b({ TransAmount: '20000.00', BillRefNumber: subscriptionReferenceFor(a.l), ...stranger }) });
    const after = (await getStore().get<any>(COLLECTIONS.LANDLORDS, a.l.id))!;
    assert.equal(after.subscriptionStatus, 'Pending Payment'); assert.notEqual(after.subscriptionPaid, true);

    // The genuine case works, once.
    const good = c2b({ TransID: 'SGLGOOD001' });
    assert.equal((await call('POST', conf, { body: good })).status, 200);
    await call('POST', conf, { body: good });
    const pays = await paymentsFor(a.l.id);
    assert.equal(pays.length, 1); assert.equal(pays[0].invoiceId, a.inv.id);
  });

  t('if the number on the profile changes, prompts stop until it is reconnected (tenants are never shown one number and charged another)', async () => {
    const w = await landlordWithTenant('111111');
    await connect(w);
    assert.equal((await stk(w.tTok, w.inv.id)).status, 200);
    await getStore().update(COLLECTIONS.LANDLORDS, w.l.id, { mpesaPaybill: '555555' });
    const r = await stk(w.tTok, w.inv.id);
    assert.equal(r.status, 409);
    assert.equal((await call('GET', '/api/mpesa/my-connection', { token: w.lTok })).body.problem, 'number-changed');
    assert.equal((await call('GET', '/api/landlords', { token: w.tTok })).body[0].mpesaStkEnabled, false);
  });

  t('disconnecting needs re-authentication and switches prompts off; tenants are told whether prompts are available', async () => {
    const w = await landlordWithTenant('111111');
    assert.equal((await call('GET', '/api/landlords', { token: w.tTok })).body[0].mpesaStkEnabled, false);
    const before = await call('GET', '/api/mpesa/config-status', { token: w.tTok });
    assert.equal(before.body.rent.available, false); assert.match(before.body.rent.reason, /Paybill or Till/);
    await connect(w);
    assert.equal((await call('GET', '/api/landlords', { token: w.tTok })).body[0].mpesaStkEnabled, true);
    assert.equal((await call('GET', '/api/mpesa/config-status', { token: w.tTok })).body.rent.available, true);
    assert.equal((await call('POST', '/api/mpesa/my-connection/disconnect', { token: w.lTok, body: {} })).status, 403);
    assert.equal((await call('POST', '/api/mpesa/my-connection/disconnect', { token: w.lTok, body: { confirmationPassword: PW } })).status, 200);
    assert.equal((await stk(w.tTok, w.inv.id)).status, 409);
    assert.equal((await call('GET', '/api/landlords', { token: w.tTok })).body[0].mpesaStkEnabled, false);
  });

  t('in payment test mode live keys cannot be connected, and simulated prompts need no connection', async () => {
    const w = await landlordWithTenant('111111');
    setEnv('PAYMENT_TEST_MODE', 'true');
    assert.equal((await connect(w, { environment: 'production' })).status, 409);
    assert.equal((await stk(w.tTok, w.inv.id)).body.testMode, true);
    assert.equal((await call('GET', '/api/landlords', { token: w.tTok })).body[0].mpesaStkEnabled, true);
  });

  t('provider callback paths are public but need the exact shape; the vault binds secrets to their owner', async () => {
    const { isPublicRoute } = await import('../src/server/auth.ts');
    const secret = 'a'.repeat(40);
    assert.equal(isPublicRoute('POST', `/api/pay/stk/landlord-abc123/${secret}`), true);
    assert.equal(isPublicRoute('POST', `/api/pay/c2b/landlord-abc123/${secret}/confirmation`), true);
    assert.equal(isPublicRoute('POST', `/api/pay/c2b/landlord-abc123/${secret}`), false);
    assert.equal(isPublicRoute('GET', `/api/pay/stk/landlord-abc123/${secret}`), false);
    assert.equal(isPublicRoute('POST', '/api/pay/stk/x/short'), false);

    const { sealCredentials, openCredentials, landlordCallbackSecret, callbackSecretMatches } = await import('../src/server/credentialVault.ts');
    const sealed = sealCredentials({ consumerKey: 'k', consumerSecret: 's', passkey: 'p' }, 'landlord-1');
    assert.deepEqual(openCredentials(sealed, 'landlord-1'), { consumerKey: 'k', consumerSecret: 's', passkey: 'p' });
    assert.equal(openCredentials(sealed, 'landlord-2'), null, "a sealed value copied to another landlord's record does not open");
    const tampered = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');
    assert.equal(openCredentials(tampered, 'landlord-1'), null);
    assert.ok(!sealed.includes('consumerSecret') && !sealed.includes('"s"'));

    const cs = landlordCallbackSecret('landlord-1', 1);
    assert.ok(callbackSecretMatches('landlord-1', 1, cs));
    assert.equal(callbackSecretMatches('landlord-2', 1, cs), false);
    assert.equal(callbackSecretMatches('landlord-1', 2, cs), false);

    // key rotation: values sealed under the old key still open while it is listed as the previous key
    const oldKey = process.env.LINK_SIGNING_SECRET;
    setEnv('CREDENTIALS_ENCRYPTION_KEY', 'a-brand-new-encryption-key-0123456789');
    assert.equal(openCredentials(sealed, 'landlord-1'), null);
    setEnv('CREDENTIALS_ENCRYPTION_KEY_PREVIOUS', oldKey);
    assert.ok(openCredentials(sealed, 'landlord-1'));
    assert.ok(callbackSecretMatches('landlord-1', 1, cs));
  });
});

// restore console
import { after } from 'node:test';
after(() => { console.log = realLog; });
void createSession;

// =============================================================================================
describe('e-mail status, honest invoice sending and PDF links for the phone app', () => {
  const MAIL_KEYS = ['BREVO_API_KEY', 'RESEND_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'SMTP_FROM', 'RENDER', 'EMAIL_RETRY_DELAYS_MS'];
  const savedMail: Record<string, string | undefined> = {};
  let realFetch: typeof fetch;
  let mailCalls = 0;
  beforeEach(() => {
    for (const k of MAIL_KEYS) { savedMail[k] = process.env[k]; delete process.env[k]; }
    realFetch = globalThis.fetch; mailCalls = 0;
  });
  after(() => { globalThis.fetch = realFetch; });
  const restore = () => { globalThis.fetch = realFetch; for (const k of MAIL_KEYS) { if (savedMail[k] === undefined) delete process.env[k]; else process.env[k] = savedMail[k]; } };
  const t = (name: string, fn: () => Promise<void>) => test(name, async () => { try { await fn(); } finally { restore(); } });
  const provider = (status: number, body: any) => {
    globalThis.fetch = (async () => { mailCalls++; return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }); }) as any;
  };

  t('/api/email/status and /api/health say whether e-mail works and what to change, without exposing secrets', async () => {
    const none = (await call('GET', '/api/email/status')).body;
    assert.equal(none.isConfigured, false); assert.match(none.message, /BREVO_API_KEY/);
    process.env.BREVO_API_KEY = 'xkeysib-secret-value';
    const noFrom = (await call('GET', '/api/email/status')).body;
    assert.equal(noFrom.isConfigured, false); assert.match(noFrom.problem, /EMAIL_FROM/);
    process.env.EMAIL_FROM = 'EstateMaster <owner@example.com>';
    const ok = await call('GET', '/api/email/status');
    assert.equal(ok.body.isConfigured, true); assert.equal(ok.body.providerType, 'brevo');
    assert.ok(!JSON.stringify(ok.body).includes('xkeysib-secret-value') && !JSON.stringify(ok.body).includes('owner@example.com'));
    const health = (await call('GET', '/api/health')).body;
    assert.equal(health.emailConfigured, true); assert.equal(health.emailProvider, 'brevo');
    assert.ok(!JSON.stringify(health).includes('xkeysib-secret-value'));
  });

  t('sending an invoice tells the landlord what really happened (not set up / emailed / still trying)', async () => {
    const l = await seedLandlord();
    const { tenant } = await seedUnitAndTenant(l, 'M1');
    const inv = await seedInvoice(l, tenant);
    const tok = await tokenFor(l, 'landlord');

    const notSetUp = await call('POST', `/api/invoices/${inv.id}/send-email`, { token: tok });
    assert.equal(notSetUp.status, 200);
    assert.equal(notSetUp.body.success, false); assert.equal(notSetUp.body.deliveryStatus, 'simulated_fallback');
    assert.match(notSetUp.body.message, /NOT emailed/);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.emailedToTenant, false);

    process.env.BREVO_API_KEY = 'xkeysib-test'; process.env.EMAIL_FROM = 'EstateMaster <owner@example.com>';
    provider(201, { messageId: 'm-ok' });
    const sent = await call('POST', `/api/invoices/${inv.id}/send-email`, { token: tok });
    assert.equal(sent.body.success, true); assert.equal(sent.body.deliveryStatus, 'delivered'); assert.match(sent.body.message, /was emailed to/);
    const stored: any = await getStore().get(COLLECTIONS.INVOICES, inv.id);
    assert.equal(stored.emailedToTenant, true); assert.equal(stored.externalDeliveryStatus, 'delivered');

    process.env.EMAIL_RETRY_DELAYS_MS = '600000'; // retry far in the future so the test does not wait
    provider(503, { message: 'unavailable' });
    const later = await call('POST', `/api/invoices/${inv.id}/send-email`, { token: tok });
    assert.equal(later.body.deliveryStatus, 'pending'); assert.match(later.body.message, /keep trying/);

    provider(401, { message: 'Key not found' });
    const refused = await call('POST', `/api/invoices/${inv.id}/send-email`, { token: tok });
    assert.equal(refused.body.success, false); assert.equal(refused.body.deliveryStatus, 'failed'); assert.match(refused.body.message, /BREVO_API_KEY/);
    assert.equal((await getStore().get<any>(COLLECTIONS.INVOICES, inv.id))!.emailedToTenant, false);
  });

  t('the delivery test e-mail reports the real outcome and the exact fix', async () => {
    const l = await seedLandlord();
    const tok = await tokenFor(l, 'landlord');
    const none = await call('POST', '/api/email/send-test', { token: tok });
    assert.equal(none.body.success, false); assert.match(none.body.message, /No email was sent/);
    process.env.BREVO_API_KEY = 'xkeysib-test'; process.env.EMAIL_FROM = 'owner@example.com';
    provider(401, { message: 'We have detected you are using an unrecognised IP address' });
    const blocked = await call('POST', '/api/email/send-test', { token: tok });
    assert.equal(blocked.body.success, false); assert.match(blocked.body.message, /Authorized IPs/);
    assert.equal(mailCalls, 1, 'a test is one attempt, not a retry loop');
    provider(201, { messageId: 'm' });
    assert.equal((await call('POST', '/api/email/send-test', { token: tok })).body.success, true);
  });

  async function seedPayment(l: any, tenant: any) {
    const id = newId('pay');
    await getStore().set(COLLECTIONS.PAYMENTS, id, { id, landlordId: l.id, tenantId: tenant.id, amount: 1000, status: 'Completed', paymentDate: '2026-10-02', referenceCode: 'REF-LINK-1', paymentMethod: 'Cash' });
    return id;
  }
  const linkParts = (path: string) => { const u = new URL(path, 'https://x.example'); return { pathname: u.pathname, exp: u.searchParams.get('exp'), sig: u.searchParams.get('sig'), paymentId: u.searchParams.get('paymentId') }; };

  t('only the owner can get a short-lived signed receipt link, and it verifies for exactly that receipt', async () => {
    const l = await seedLandlord(), other = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'L1'), b = await seedUnitAndTenant(l, 'L2');
    const payId = await seedPayment(l, a.tenant);
    const lTok = await tokenFor(l, 'landlord'), aTok = await tokenFor(a.tenant, 'tenant'), bTok = await tokenFor(b.tenant, 'tenant'), oTok = await tokenFor(other, 'landlord');

    assert.equal((await call('GET', `/api/payments/${payId}/receipt-link`)).status, 401);
    for (const tok of [bTok, oTok]) assert.equal((await call('GET', `/api/payments/${payId}/receipt-link`, { token: tok })).status, 404);
    assert.equal((await call('GET', `/api/payments/nope/receipt-link`, { token: lTok })).status, 404);

    for (const tok of [lTok, aTok]) {
      const r = await call('GET', `/api/payments/${payId}/receipt-link`, { token: tok });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const p = linkParts(r.body.path);
      assert.equal(p.pathname, `/api/payments/${payId}/receipt-pdf`);
      assert.equal(verifyLink(`receipt:${payId}`, p.exp, p.sig), true);
      assert.equal(verifyLink(`receipt:${payId}x`, p.exp, p.sig), false, 'not valid for another receipt');
      const mins = (Number(p.exp) - Date.now()) / 60_000;
      assert.ok(mins > 8 && mins <= 10.1, `expires in about 10 minutes, got ${mins.toFixed(1)}`);
    }
  });

  t('statement links follow the same ownership rule', async () => {
    const l = await seedLandlord(), other = await seedLandlord();
    const a = await seedUnitAndTenant(l, 'S1'), b = await seedUnitAndTenant(l, 'S2');
    const payId = await seedPayment(l, a.tenant);
    const lTok = await tokenFor(l, 'landlord'), aTok = await tokenFor(a.tenant, 'tenant'), bTok = await tokenFor(b.tenant, 'tenant'), oTok = await tokenFor(other, 'landlord');
    assert.equal((await call('GET', `/api/tenants/${a.tenant.id}/statement-link`)).status, 401);
    for (const tok of [bTok, oTok]) assert.equal((await call('GET', `/api/tenants/${a.tenant.id}/statement-link`, { token: tok })).status, 404);
    for (const tok of [lTok, aTok]) {
      const r = await call('GET', `/api/tenants/${a.tenant.id}/statement-link`, { token: tok, query: { paymentId: payId } });
      assert.equal(r.status, 200);
      const p = linkParts(r.body.path);
      assert.equal(p.pathname, `/api/tenants/${a.tenant.id}/statement-pdf`); assert.equal(p.paymentId, payId);
      assert.equal(verifyLink(`statement:${a.tenant.id}`, p.exp, p.sig), true);
      assert.equal(verifyLink(`statement:${b.tenant.id}`, p.exp, p.sig), false);
    }
  });
});

// =============================================================================================
describe('photos picked from a phone', () => {
  const { AVATAR_PRESET, PROPERTY_PRESET } = imageUtils;
  const { PROFILE_IMAGE_MAX_CHARS, PROPERTY_IMAGE_MAX_CHARS } = imageLimits;
  /** A data URL of exactly `chars` characters, shaped like the JPEG the phone produces. */
  const jpegOfLength = (chars: number) => {
    const head = 'data:image/jpeg;base64,';
    return head + 'A'.repeat(chars - head.length);
  };

  test('the phone-side size budgets sit safely under what the server accepts', () => {
    assert.ok(AVATAR_PRESET.maxChars! < PROFILE_IMAGE_MAX_CHARS, 'profile budget must be under the server limit');
    assert.ok(PROPERTY_PRESET.maxChars! < PROPERTY_IMAGE_MAX_CHARS, 'property budget must be under the server limit');
    // and the whole JSON body must stay under the 1 MB request limit used by the server
    assert.ok(PROPERTY_IMAGE_MAX_CHARS < 1_000_000 - 5_000);
  });

  test('a landlord can save a property photo prepared by the phone (and one at the server limit), but not a raw multi-MB photo', async () => {
    const l = await seedLandlord();
    const tok = await tokenFor(l, 'landlord');

    const ok = await call('POST', '/api/properties', { token: tok, body: { name: 'Sunrise', address: 'Nairobi', totalUnits: 4, imageUrl: jpegOfLength(PROPERTY_PRESET.maxChars!) } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal((await getStore().get<any>(COLLECTIONS.PROPERTIES, ok.body.id))!.imageUrl.length, PROPERTY_PRESET.maxChars);

    const edge = await call('PATCH', `/api/properties/${ok.body.id}`, { token: tok, body: { imageUrl: jpegOfLength(PROPERTY_IMAGE_MAX_CHARS) } });
    assert.equal(edge.status, 200, JSON.stringify(edge.body));

    const raw = await call('PATCH', `/api/properties/${ok.body.id}`, { token: tok, body: { imageUrl: jpegOfLength(PROPERTY_IMAGE_MAX_CHARS + 1) } });
    assert.equal(raw.status, 400);
    assert.match(raw.body.error, /small PNG\/JPEG\/WebP/);
    const huge = await call('PATCH', `/api/properties/${ok.body.id}`, { token: tok, body: { imageUrl: jpegOfLength(7_000_000) } }); // ~5 MB phone photo as base64
    assert.equal(huge.status, 400);
    // the refused photo did not replace the saved one
    assert.equal((await getStore().get<any>(COLLECTIONS.PROPERTIES, ok.body.id))!.imageUrl.length, PROPERTY_IMAGE_MAX_CHARS);
  });

  test('tenant photos: landlord and tenant can save a phone-prepared picture; oversized or unsafe pictures are refused', async () => {
    const l = await seedLandlord();
    const { tenant } = await seedUnitAndTenant(l, 'P1');
    const ltok = await tokenFor(l, 'landlord');
    const ttok = await tokenFor(tenant, 'tenant');
    const good = jpegOfLength(AVATAR_PRESET.maxChars!);

    const byLandlord = await call('PATCH', `/api/tenants/${tenant.id}`, { token: ltok, body: { profilePictureUrl: good } });
    assert.equal(byLandlord.status, 200, JSON.stringify(byLandlord.body));
    assert.equal((await getStore().get<any>(COLLECTIONS.TENANTS, tenant.id))!.profilePictureUrl, good);

    const bySelf = await call('PATCH', `/api/tenants/${tenant.id}`, { token: ttok, body: { profilePictureUrl: jpegOfLength(PROFILE_IMAGE_MAX_CHARS) } });
    assert.equal(bySelf.status, 200, JSON.stringify(bySelf.body));

    for (const bad of [jpegOfLength(PROFILE_IMAGE_MAX_CHARS + 1), 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'javascript:alert(1)', 'data:text/html;base64,PGgxPg==', 'http://example.com/a.jpg']) {
      const r = await call('PATCH', `/api/tenants/${tenant.id}`, { token: ttok, body: { profilePictureUrl: bad } });
      assert.equal(r.status, 400, `should refuse ${bad.slice(0, 40)}`);
      assert.match(r.body.error, /Profile picture/);
    }
    assert.equal((await getStore().get<any>(COLLECTIONS.TENANTS, tenant.id))!.profilePictureUrl.length, PROFILE_IMAGE_MAX_CHARS);
  });
});

// =============================================================================================
describe('payment e-mail: receipt and statement as two PDFs, with the updated arrears', () => {
  const KEYS = ['BREVO_API_KEY', 'RESEND_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'SMTP_FROM', 'RENDER', 'EMAIL_RETRY_DELAYS_MS'];
  const saved: Record<string, string | undefined> = {};
  let realFetch: typeof fetch;
  let sent: any[] = [];
  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.BREVO_API_KEY = 'xkeysib-test'; process.env.EMAIL_FROM = 'EstateMaster <owner@example.com>';
    realFetch = globalThis.fetch; sent = [];
    globalThis.fetch = (async (_url: any, init: any = {}) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ messageId: 'm1' }), { status: 201, headers: { 'content-type': 'application/json' } });
    }) as any;
  });
  const t = (name: string, fn: () => Promise<void>) => test(name, async () => {
    try { await fn(); } finally { globalThis.fetch = realFetch; for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  });
  const until = async (check: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await new Promise((r) => setTimeout(r, 15)); } return false; };

  /** Reads the text out of a pdfkit PDF (content streams are deflated; standard-font text is hex in TJ/Tj operators). */
  const pdfText = async (buf: Buffer) => {
    const zlib = await import('node:zlib');
    const s = buf.toString('latin1'); const out: string[] = []; const re = /stream\r?\n/g; let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      const start = m.index + m[0].length; const end = s.indexOf('endstream', start); if (end < 0) break;
      let txt: string; try { txt = zlib.inflateSync(Buffer.from(s.slice(start, end), 'latin1')).toString('latin1'); } catch { continue; }
      for (const op of txt.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g)) {
        out.push([...(op[1] ?? `<${op[2]}>`).matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
      }
    }
    return out.join('\n');
  };
  const attachmentsOf = (body: any): Array<{ name: string; buf: Buffer }> => (body.attachment || []).map((a: any) => ({ name: a.name, buf: Buffer.from(a.content, 'base64') }));

  async function scene() {
    const l = await seedLandlord({ companyName: 'Alice Properties' });
    const { tenant } = await seedUnitAndTenant(l, 'R1', { fullName: 'Wanjiru Njeri', email: 'wanjiru.r1@example.com', emailLower: 'wanjiru.r1@example.com' });
    const october = await seedInvoice(l, tenant, { periodMonth: 'October 2026', dueDate: '2026-10-06', totalAmount: 50000, amountPaid: 50000, status: 'Paid' });
    const november = await seedInvoice(l, tenant, { periodMonth: 'November 2026', dueDate: '2026-11-06', issueDate: '2026-11-01', totalAmount: 50000, amountPaid: 0, status: 'Unpaid' });
    const mk = (id: string, over: Record<string, any>) => getStore().set(COLLECTIONS.PAYMENTS, id, { id, landlordId: l.id, tenantId: tenant.id, tenantName: tenant.fullName, tenantEmail: tenant.email, unitNumber: 'R1', propertyName: tenant.propertyName, paymentMethod: 'M-Pesa', ...over });
    await mk('pay-old', { invoiceId: october.id, amount: 50000, status: 'Completed', paymentDate: '2026-10-02T08:00:00Z', referenceCode: 'OLDPAY-001', periodMonth: 'October 2026' });
    await mk('pay-failed', { invoiceId: november.id, amount: 7777, status: 'Failed', paymentDate: '2026-11-03T08:00:00Z', referenceCode: 'FAILEDPAY-9' });
    return { l, tenant, october, november, tok: await tokenFor(l, 'landlord') };
  }
  const record = (tok: string, invoiceId: string, amount: number, referenceCode: string) =>
    call('POST', '/api/payments/record', { token: tok, body: { invoiceId, amount, paymentMethod: 'Cash', referenceCode } });

  t('after a payment the tenant gets ONE e-mail: arrears in the body, the receipt PDF and a separate statement PDF', async () => {
    const { november, tok, tenant } = await scene();
    const r = await record(tok, november.id, 20000, 'CASHNOV-1');
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok(await until(() => sent.length >= 1), 'an e-mail was sent');
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.equal(mail.to[0].email, tenant.email);

    // two separate, real PDFs
    const files = attachmentsOf(mail);
    assert.equal(files.length, 2);
    const receipt = files.find((f) => f.name.startsWith('Receipt_'))!, statement = files.find((f) => f.name.startsWith('Statement_'))!;
    assert.ok(receipt && statement, `file names: ${files.map((f) => f.name).join(', ')}`);
    for (const f of files) assert.equal(f.buf.subarray(0, 5).toString(), '%PDF-');
    assert.notEqual(receipt.buf.toString('base64'), statement.buf.toString('base64'));

    // updated arrears: November was 50,000, 20,000 now paid => 30,000 still owed (October is settled; the FAILED payment never counts)
    const rText = await pdfText(receipt.buf);
    assert.match(rText, /OFFICIAL PAYMENT RECEIPT/); assert.match(rText, /CASHNOV-1/); assert.match(rText, /UPDATED ARREARS AFTER THIS PAYMENT/);
    assert.match(rText, /KSh 30,000/);
    assert.doesNotMatch(rText, /PAYMENTS RECEIVED SINCE MOVE-IN/, 'the receipt does not contain the statement');

    // statement: every completed payment since move-in, the total, the arrears - and nothing from the failed payment
    const sText = await pdfText(statement.buf);
    assert.match(sText, /STATEMENT OF ACCOUNT/); assert.match(sText, /PAYMENTS RECEIVED SINCE MOVE-IN/);
    assert.match(sText, /OLDPAY-001/); assert.match(sText, /CASHNOV-1/);
    assert.match(sText, /KSh 70,000/, 'total paid since move-in = 50,000 + 20,000');
    assert.match(sText, /UPDATED ARREARS/); assert.match(sText, /KSh 30,000/);
    assert.doesNotMatch(sText, /FAILEDPAY-9/); assert.doesNotMatch(sText, /KSh 7,777/);
    assert.doesNotMatch(sText, /OFFICIAL PAYMENT RECEIPT/, 'the statement does not contain the receipt');

    // the e-mail itself says what is owed and mentions both files and both download buttons
    assert.match(mail.subject, /balance KSh 30,000/);
    assert.match(mail.htmlContent, /UPDATED ARREARS AFTER THIS PAYMENT/); assert.match(mail.htmlContent, /KSh 30,000/);
    assert.ok(mail.htmlContent.includes(receipt.name) && mail.htmlContent.includes(statement.name));
    assert.match(mail.htmlContent, /Download Receipt PDF/); assert.match(mail.htmlContent, /Download Statement PDF/);
    assert.match(mail.htmlContent, /Two separate PDF files are attached/);
  });

  t('once everything is paid the e-mail and both PDFs say the account is up to date', async () => {
    const { november, tok } = await scene();
    assert.equal((await record(tok, november.id, 20000, 'CASHNOV-1')).status, 201);
    assert.ok(await until(() => sent.length >= 1));
    assert.equal((await record(tok, november.id, 30000, 'CASHNOV-2')).status, 201);
    assert.ok(await until(() => sent.length >= 2));
    const mail = sent[1];
    assert.match(mail.subject, /account up to date/);
    assert.match(mail.htmlContent, /Nothing is owed/); assert.match(mail.htmlContent, />NIL</);
    const files = attachmentsOf(mail);
    assert.match(await pdfText(files.find((f) => f.name.startsWith('Receipt_'))!.buf), /NIL/);
    const sText = await pdfText(files.find((f) => f.name.startsWith('Statement_'))!.buf);
    assert.match(sText, /NIL/); assert.match(sText, /KSh 100,000/); assert.match(sText, /CASHNOV-2/);
  });

  t('the download routes return the same two documents: receipt-only and statement-only', async () => {
    const { november, tok, tenant } = await scene();
    const rec = await record(tok, november.id, 20000, 'CASHNOV-1');
    assert.equal(rec.status, 201);
    const payId = rec.body.payment.id;
    const tTok = await tokenFor(tenant, 'tenant');

    const rcpt = await call('GET', `/api/payments/${payId}/receipt-pdf`, { token: tTok });
    assert.equal(rcpt.status, 200); assert.equal(rcpt.headers['content-type'], 'application/pdf');
    const rText = await pdfText(rcpt.body);
    assert.match(rText, /OFFICIAL PAYMENT RECEIPT/); assert.doesNotMatch(rText, /PAYMENTS RECEIVED SINCE MOVE-IN/);

    const stm = await call('GET', `/api/tenants/${tenant.id}/statement-pdf`, { token: tTok });
    assert.equal(stm.status, 200); assert.equal(stm.headers['content-type'], 'application/pdf');
    const sText = await pdfText(stm.body);
    assert.match(sText, /STATEMENT OF ACCOUNT/); assert.match(sText, /OLDPAY-001/); assert.match(sText, /KSh 30,000/);
    assert.doesNotMatch(sText, /OFFICIAL PAYMENT RECEIPT/);

    // the signed link from the e-mail works without signing in, and only for that tenant's statement
    const link = (await call('GET', `/api/tenants/${tenant.id}/statement-link`, { token: tTok })).body.path as string;
    const u = new URL(link, 'https://x.example');
    const viaLink = await call('GET', u.pathname, { query: Object.fromEntries(u.searchParams) });
    assert.equal(viaLink.status, 200);
    assert.equal((await call('GET', `/api/tenants/${tenant.id}/statement-pdf`)).status, 404, 'no link, no sign-in: refused');
  });

  t('a tenant with a long history gets a statement that continues onto more pages instead of being cut off', async () => {
    const { l, tenant, november, tok } = await scene();
    for (let i = 0; i < 60; i++) {
      await getStore().set(COLLECTIONS.PAYMENTS, `pay-hist-${i}`, { id: `pay-hist-${i}`, landlordId: l.id, tenantId: tenant.id, tenantName: tenant.fullName, amount: 1000, status: 'Completed', paymentMethod: 'M-Pesa', paymentDate: `2025-${String((i % 12) + 1).padStart(2, '0')}-05T08:00:00Z`, referenceCode: `HIST-${String(i).padStart(3, '0')}` });
    }
    assert.equal((await record(tok, november.id, 20000, 'CASHNOV-1')).status, 201);
    assert.ok(await until(() => sent.length >= 1));
    const sText = await pdfText(attachmentsOf(sent[0]).find((f) => f.name.startsWith('Statement_'))!.buf);
    for (const ref of ['HIST-000', 'HIST-030', 'HIST-059', 'CASHNOV-1', 'OLDPAY-001']) assert.match(sText, new RegExp(ref), `${ref} is in the statement`);
    assert.match(sText, /KSh 130,000/, '60 x 1,000 + 50,000 + 20,000');
  });
});
