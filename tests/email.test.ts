/**
 * E-mail delivery: provider selection, the exact requests sent to the HTTPS providers, plain-language failure reasons,
 * hard time limits and the background retry. The e-mail provider is replaced by a recording fetch (no network).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.LINK_SIGNING_SECRET = 'test-link-secret-0123456789abcdefghijklmnop';

const { MemoryStore, setStore, getStore } = await import('../src/server/store.ts');
const { COLLECTIONS } = await import('../src/server/db.ts');
const mail = await import('../src/lib/emailService.ts');
const { dispatchSystemEmail, sendOtpEmail } = await import('../src/server/mailer.ts');

const MAIL_ENV = ['BREVO_API_KEY', 'RESEND_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_SECURE', 'SMTP_FROM', 'EMAIL_FROM',
  'RENDER', 'EMAIL_RETRY_DELAYS_MS', 'EMAIL_HTTP_TIMEOUT_MS', 'SMTP_ALLOW_SELF_SIGNED'];
const saved: Record<string, string | undefined> = {};
let realFetch: typeof fetch;
let calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
let script: Array<{ status: number; body?: any } | 'hang'> = [];
const realLog = console.log, realErr = console.error;

const reply = (status: number, b: any) => new Response(JSON.stringify(b ?? {}), { status, headers: { 'content-type': 'application/json' } });
function installProvider(responses: typeof script) {
  calls = []; script = [...responses];
  globalThis.fetch = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), headers: Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)])), body: init.body ? JSON.parse(init.body) : undefined });
    const next = script.length > 1 ? script.shift()! : script[0];
    if (next === 'hang') {
      return new Promise((_res, rej) => init.signal?.addEventListener('abort', () => { const e: any = new Error('aborted'); e.name = 'AbortError'; rej(e); }));
    }
    return reply(next.status, next.body);
  }) as any;
}
const until = async (check: () => Promise<boolean> | boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return false;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const brevo = () => { process.env.BREVO_API_KEY = 'xkeysib-test-key'; process.env.EMAIL_FROM = 'EstateMaster <owner@example.com>'; };
const logOf = async (id: string) => (await getStore().get<any>(COLLECTIONS.EMAILS, id))!;
const msg = (over: Record<string, any> = {}) => ({ recipientEmail: 'Tenant@Example.com', recipientName: 'Tenant One', subject: 'Payment receipt', bodyHtml: '<p>Hello</p>', emailType: 'Payment Receipt' as const, ...over });

beforeEach(() => {
  for (const k of MAIL_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  realFetch = globalThis.fetch;
  setStore(new MemoryStore());
  console.log = () => undefined; console.error = () => undefined;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog; console.error = realErr;
  for (const k of MAIL_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('provider selection and configuration problems', () => {
  test('nothing configured, or a sender missing, means "not configured" with a reason - never a silent half-setup', () => {
    assert.equal(mail.getEmailConfig().isConfigured, false);
    process.env.BREVO_API_KEY = 'xkeysib-test-key';
    const c = mail.getEmailConfig();
    assert.equal(c.isConfigured, false);
    assert.match(String(c.problem), /EMAIL_FROM/);
    process.env.EMAIL_FROM = 'not an address';
    assert.equal(mail.getEmailConfig().isConfigured, false);
    process.env.EMAIL_FROM = 'EstateMaster <owner@example.com>';
    const ok = mail.getEmailConfig();
    assert.equal(ok.isConfigured, true); assert.equal(ok.providerType, 'brevo'); assert.equal(ok.transport, 'https'); assert.equal(ok.problem, undefined);
  });

  test('HTTPS providers win over SMTP; on Render SMTP is reported as unable to work', () => {
    process.env.GMAIL_USER = 'owner@gmail.com'; process.env.GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';
    assert.equal(mail.getEmailConfig().providerType, 'gmail');
    assert.equal(mail.getEmailConfig().problem, undefined, 'off Render SMTP is fine');
    process.env.RENDER = 'true';
    const onRender = mail.getEmailConfig();
    assert.equal(onRender.hostBlocksSmtp, true);
    assert.match(String(onRender.problem), /Render/); assert.match(String(onRender.problem), /BREVO_API_KEY/);
    brevo();
    const fixed = mail.getEmailConfig();
    assert.equal(fixed.providerType, 'brevo'); assert.equal(fixed.hostBlocksSmtp, false); assert.equal(fixed.problem, undefined);
  });

  test('sender parsing', () => {
    assert.deepEqual(mail.parseFrom('"EstateMaster Kenya" <a@b.co>'), { name: 'EstateMaster Kenya', email: 'a@b.co' });
    assert.deepEqual(mail.parseFrom('EstateMaster <a@b.co>'), { name: 'EstateMaster', email: 'a@b.co' });
    assert.deepEqual(mail.parseFrom('a@b.co'), { name: 'EstateMaster Kenya', email: 'a@b.co' });
    for (const bad of ['', 'nobody', 'a@b', 'Name <>', '<a@b.co> extra <c@d.co>']) assert.equal(mail.parseFrom(bad), null, bad);
  });
});

describe('what is sent to the providers', () => {
  test('Brevo: correct endpoint, key, sender, recipient, serial in subject and the PDF attached as base64', async () => {
    brevo();
    installProvider([{ status: 201, body: { messageId: '<abc@smtp-relay.brevo.com>' } }]);
    const pdf = Buffer.from('%PDF-1.4 fake receipt');
    const r = await mail.sendPersonalizedEmail({ ...msg({ recipientName: 'Tenant\r\nBcc: evil@example.com' }), serialNumber: 'SN-RCT-2026-AAAA1111', attachments: [{ filename: 'Receipt.pdf', content: pdf, contentType: 'application/pdf' }] });
    assert.equal(r.externalDelivered, true); assert.equal(r.status, 'delivered'); assert.equal(r.messageId, '<abc@smtp-relay.brevo.com>');
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c.url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(c.headers['api-key'], 'xkeysib-test-key');
    assert.deepEqual(c.body.sender, { name: 'EstateMaster', email: 'owner@example.com' });
    assert.equal(c.body.to[0].email, 'Tenant@Example.com');
    assert.ok(!/[\r\n]/.test(c.body.to[0].name), 'a name cannot smuggle extra header lines');
    assert.match(c.body.subject, /Payment receipt \[SN-RCT-2026-AAAA1111\]$/);
    assert.match(c.body.htmlContent, /Hello/);
    assert.deepEqual(c.body.attachment, [{ name: 'Receipt.pdf', content: pdf.toString('base64') }]);
  });

  test('Resend: bearer key, from, to and attachments in its format', async () => {
    process.env.RESEND_API_KEY = 're_test_key'; process.env.EMAIL_FROM = 'owner@example.com';
    installProvider([{ status: 200, body: { id: 'resend-id-1' } }]);
    const r = await mail.sendPersonalizedEmail({ ...msg(), attachments: [{ filename: 'R.pdf', content: Buffer.from('x') }] });
    assert.equal(r.externalDelivered, true); assert.equal(r.messageId, 'resend-id-1');
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    assert.equal(calls[0].headers.authorization, 'Bearer re_test_key');
    assert.equal(calls[0].body.from, 'EstateMaster Kenya <owner@example.com>');
    assert.deepEqual(calls[0].body.to, ['Tenant@Example.com']);
    assert.deepEqual(calls[0].body.attachments, [{ filename: 'R.pdf', content: Buffer.from('x').toString('base64') }]);
  });

  test('not configured: nothing is sent and the reason is reported', async () => {
    installProvider([{ status: 201 }]);
    const r = await mail.sendPersonalizedEmail(msg());
    assert.equal(r.status, 'not_configured'); assert.equal(r.externalDelivered, false); assert.equal(calls.length, 0);
  });
});

describe('failures are explained in plain language', () => {
  const run = async (status: number, body: any) => { brevo(); installProvider([{ status, body }]); return mail.sendPersonalizedEmail(msg()); };

  test('refused key, blocked IP and unverified sender each say what to change and are not retried', async () => {
    const key = await run(401, { code: 'unauthorized', message: 'Key not found' });
    assert.equal(key.status, 'failed'); assert.equal(key.transient, false); assert.match(String(key.errorHint), /BREVO_API_KEY/);
    const ip = await run(401, { code: 'unauthorized', message: 'We have detected you are using an unrecognised IP address 1.2.3.4' });
    assert.equal(ip.transient, false); assert.match(String(ip.errorHint), /Authorized IPs/);
    const sender = await run(400, { code: 'invalid_parameter', message: 'valid sender email required' });
    assert.equal(sender.transient, false); assert.match(String(sender.errorHint), /EMAIL_FROM/);
  });

  test('a brand-new Brevo account that is not activated yet, and the daily limit, are explained - not blamed on the key', async () => {
    const off = await run(403, { code: 'permission_denied', message: 'Your account is not yet activated. Please contact contact@brevo.com in order to activate it.' });
    assert.equal(off.status, 'failed'); assert.equal(off.transient, false);
    assert.match(String(off.errorHint), /not activated your account yet/); assert.doesNotMatch(String(off.errorHint), /BREVO_API_KEY/);
    const cap = await run(429, { code: 'too_many_requests', message: 'You have reached your daily sending limit' });
    assert.equal(cap.transient, false, 'retrying within the same day cannot help'); assert.match(String(cap.errorHint), /daily sending limit/);
  });

  test('busy / down provider is temporary; an unknown recipient is permanent', async () => {
    assert.equal((await run(503, { message: 'unavailable' })).transient, true);
    assert.equal((await run(429, { message: 'slow down' })).transient, true);
    assert.equal((await run(400, { message: 'email address is invalid' })).transient, false);
  });

  test('SMTP errors: unreachable on Render points at the blocked ports; bad login points at the App Password', () => {
    process.env.RENDER = 'true';
    const t = mail.classifyEmailError(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' }), 'gmail');
    assert.equal(t.transient, true); assert.match(t.hint, /Render/); assert.match(t.hint, /BREVO_API_KEY/);
    const a = mail.classifyEmailError(Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 }), 'gmail');
    assert.equal(a.transient, false); assert.match(a.hint, /App Password/);
    const perm = mail.classifyEmailError(Object.assign(new Error('mailbox unavailable'), { responseCode: 550 }), 'custom_smtp');
    assert.equal(perm.transient, false);
    const temp = mail.classifyEmailError(Object.assign(new Error('try later'), { responseCode: 451 }), 'custom_smtp');
    assert.equal(temp.transient, true);
  });

  test('a provider that never answers is cut off at the time limit instead of holding the request open', async () => {
    brevo(); process.env.EMAIL_HTTP_TIMEOUT_MS = '60';
    installProvider(['hang']);
    const started = Date.now();
    const r = await mail.sendPersonalizedEmail(msg());
    assert.ok(Date.now() - started < 1500, 'returned quickly');
    assert.equal(r.status, 'failed'); assert.equal(r.transient, true); assert.match(String(r.error), /did not answer/);
  });
});

describe('dispatch: logging and background retry', () => {
  test('delivered: logged as delivered with the provider message id', async () => {
    brevo(); installProvider([{ status: 201, body: { messageId: 'm-1' } }]);
    const r = await dispatchSystemEmail(msg());
    assert.equal(r.deliveryStatus, 'delivered');
    const log = await logOf(r.emailLog.id);
    assert.equal(log.externalDeliveryStatus, 'delivered'); assert.equal(log.deliveryMessageId, 'm-1'); assert.equal(log.recipientEmail, 'tenant@example.com');
  });

  test('a temporary failure is retried in the background and the log + the document status follow', async () => {
    brevo(); process.env.EMAIL_RETRY_DELAYS_MS = '15,15';
    installProvider([{ status: 503, body: { message: 'unavailable' } }, { status: 201, body: { messageId: 'm-2' } }]);
    let result: boolean | undefined;
    const r = await dispatchSystemEmail({ ...msg(), onRetryResult: (d) => { result = d; } });
    assert.equal(r.deliveryStatus, 'pending'); assert.equal(r.externalDelivered, false);
    assert.equal((await logOf(r.emailLog.id)).externalDeliveryStatus, 'pending');
    assert.ok(await until(async () => (await logOf(r.emailLog.id)).externalDeliveryStatus === 'delivered'), 'delivered by the retry');
    const log = await logOf(r.emailLog.id);
    assert.equal(log.deliveryMessageId, 'm-2'); assert.equal(log.deliveryAttempts, 2); assert.equal(log.deliveryError, '');
    assert.equal(calls.length, 2); assert.equal(result, true);
    assert.equal(calls[0].body.subject, calls[1].body.subject, 'the retry is the same message (same serial)');
  });

  test('retries stop after the last delay and the message is marked failed', async () => {
    brevo(); process.env.EMAIL_RETRY_DELAYS_MS = '5,5';
    installProvider([{ status: 503, body: { message: 'unavailable' } }]);
    let result: boolean | undefined;
    const r = await dispatchSystemEmail({ ...msg(), onRetryResult: (d) => { result = d; } });
    assert.ok(await until(() => result === false), 'gives up');
    assert.equal(calls.length, 3, 'one send + two retries');
    const log = await logOf(r.emailLog.id);
    assert.equal(log.externalDeliveryStatus, 'failed'); assert.equal(log.deliveryAttempts, 3); assert.match(log.deliveryHint, /try again|busy/i);
  });

  test('a permanent failure is not retried and keeps the fix in the log', async () => {
    brevo(); process.env.EMAIL_RETRY_DELAYS_MS = '5,5';
    installProvider([{ status: 401, body: { message: 'Key not found' } }]);
    const r = await dispatchSystemEmail(msg());
    assert.equal(r.deliveryStatus, 'failed');
    await pause(80);
    assert.equal(calls.length, 1);
    assert.match((await logOf(r.emailLog.id)).deliveryHint, /BREVO_API_KEY/);
  });

  test('retry: false sends once; not configured is stored as an in-app message only', async () => {
    brevo(); process.env.EMAIL_RETRY_DELAYS_MS = '5';
    installProvider([{ status: 503 }]);
    const once = await dispatchSystemEmail({ ...msg(), retry: false });
    assert.equal(once.deliveryStatus, 'failed'); await pause(60); assert.equal(calls.length, 1);

    delete process.env.BREVO_API_KEY; delete process.env.EMAIL_FROM; installProvider([{ status: 201 }]);
    const none = await dispatchSystemEmail(msg());
    assert.equal(none.deliveryStatus, 'simulated_fallback'); assert.equal(calls.length, 0);
    assert.equal((await logOf(none.emailLog.id)).deliveryAttempts, 0);
  });

  test('verification codes are never retried in the background or kept in the log', async () => {
    brevo(); process.env.EMAIL_RETRY_DELAYS_MS = '5,5';
    installProvider([{ status: 503, body: { message: 'unavailable' } }]);
    const delivered = await sendOtpEmail({ to: 'tenant@example.com', name: 'Tenant', otp: '482913', purpose: 'sign-in' });
    assert.equal(delivered, false);
    await pause(80);
    assert.equal(calls.length, 1, 'a code that arrives minutes late is useless, so it is not queued');
    const logs = await getStore().list<any>(COLLECTIONS.EMAILS);
    assert.equal(logs.length, 1); assert.ok(!JSON.stringify(logs).includes('482913'), 'the code is not stored');
    assert.equal(logs[0].externalDeliveryStatus, 'failed');
  });
});
