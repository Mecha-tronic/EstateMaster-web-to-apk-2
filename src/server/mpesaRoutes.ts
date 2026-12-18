/**
 * Safaricom Daraja integration (STK push + C2B), hardened and PER LANDLORD.
 *
 *  - RENT goes to the paybill / till of the landlord who owns the invoice, using THAT landlord's own Daraja credentials
 *    (stored encrypted, see daraja.ts / credentialVault.ts). There is no fallback to the platform shortcode for rent.
 *  - The annual LICENCE fee is the only thing paid to the platform's own shortcode (environment variables).
 *  - NO hard-coded credentials, NO "simulation mode" that fabricates receipts, NO simulate-approval endpoint
 *    (PAYMENT_TEST_MODE is the one clearly-labelled, startup-guarded exception).
 *  - Provider callbacks arrive on a secret path and are then CONFIRMED against Daraja's STK Query API, asked with the same
 *    credentials that started the payment, before any money is posted. Amount and phone are checked against the persisted checkout.
 *  - Checkouts are persisted (survive restarts / multiple instances) and single-use.
 *  - Rent is posted only through the ledger (idempotent by M-Pesa receipt); subscriptions only on a verified payment.
 */
import crypto from 'crypto';
import { getStore, DELETE_FIELD } from './store.js';
import { COLLECTIONS } from './db.js';
import { AuthContext, ReqLike, ResLike, clientIp, rateLimit, requireLandlord, createChallenge, verifyChallenge } from './auth.js';
import { App, body, h, num, str } from './http.js';
import { logSecurityEvent } from './audit.js';
import { activateSubscription, PLATFORM_SUBSCRIPTION_AMOUNT } from './subscription.js';
import { processInboundTransaction, refKey } from './ledger.js';
import { routeInboundCredit, BankRouteDeps, writeWebhookAudit } from './bankRoutes.js';
import { normalizeMpesaC2B, normalizeMpesaStk, remainingBalance, PayloadError, NormalizedBankTxn } from '../lib/bankService.js';
import { normalizeKenyanPhone, isValidKenyanPhone } from './guards.js';
import { timingSafeEqualStrings } from '../lib/security.js';
import { escapeHtml, newId, verifyPasswordCredential } from '../lib/security.js';
import { isTestMode } from './config.js';
import { dispatchSystemEmail, sendOtpEmail } from './mailer.js';
import { maskEmail } from './accounts.js';
import { callbackSecretMatches, landlordCallbackSecret } from './credentialVault.js';
import {
  CredProblem, DarajaCreds, DarajaEnv, MpesaCredentialDoc, darajaTimestamp, digitsOnly, getCredentialDoc, getDarajaConfig, getDarajaToken,
  loadRentCreds, openCredentialDoc, platformAuthError, platformCreds, sealCredentialDoc, stkPassword, stkQuery, timedFetch, baseUrlFor
} from './daraja.js';
import type { FinancialAuditEntry, Invoice, Landlord, Payment, Tenant } from '../types.js';

export { getDarajaConfig } from './daraja.js';

interface Checkout {
  id: string; // CheckoutRequestID
  merchantRequestId: string;
  type: 'rent' | 'subscription';
  landlordId?: string; invoiceId?: string; tenantId?: string;
  initiatedBy: string; initiatedRole: 'landlord' | 'tenant';
  phone: string; amount: number; accountRef: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  resultDesc?: string; receiptCode?: string; paymentId?: string;
  /** Whose Daraja credentials started this payment. Confirmation always uses the same ones. */
  credentialSource?: 'platform' | 'landlord';
  environment?: DarajaEnv;
  /** Callback said success but Daraja could not be reached to confirm; the poller finishes the job. */
  callbackSucceeded?: boolean; callbackReceipt?: string;
  /** Created in PAYMENT_TEST_MODE: no prompt was sent and no money moves. Completed by the poller. */
  test?: boolean;
  createdAt: string; lastQueryAt?: string;
}

const publicBase = () => (process.env.MPESA_CALLBACK_BASE_URL || process.env.APP_URL || '').replace(/\/$/, '');

/** Plain-language reason a rent prompt is unavailable, written for whoever is asking. */
function problemText(p: CredProblem | undefined, role: 'landlord' | 'tenant'): string {
  if (role === 'tenant') {
    return p === 'not-connected'
      ? 'Your landlord has not switched on M-Pesa prompts yet. Please pay to the Paybill or Till shown on this page, then keep your M-Pesa confirmation code.'
      : 'M-Pesa prompts are temporarily unavailable for your landlord. Please pay to the Paybill or Till shown on this page, then keep your M-Pesa confirmation code.';
  }
  if (p === 'number-changed') return 'The Paybill/Till on your profile no longer matches the M-Pesa account you connected. Reconnect it under Profile > M-Pesa collection.';
  if (p === 'unreadable') return 'Your saved M-Pesa keys can no longer be read. Please enter them again under Profile > M-Pesa collection.';
  return 'Connect your own M-Pesa under Profile > M-Pesa collection so tenants can pay by prompt straight into your Paybill or Till.';
}

/** The credentials a stored checkout must be confirmed with. */
async function credsForCheckout(co: Checkout): Promise<DarajaCreds | null> {
  if (co.credentialSource === 'landlord') {
    const doc = co.landlordId ? await getCredentialDoc(co.landlordId) : undefined;
    return doc ? openCredentialDoc(doc) : null;
  }
  return platformCreds();
}

export function registerMpesaRoutes(app: App, deps: BankRouteDeps) {
  const store = () => getStore();
  const isProd = process.env.NODE_ENV === 'production';
  const devUnsigned = !isProd && process.env.BANK_WEBHOOKS_ALLOW_UNSIGNED_DEV === 'true';

  const secretOk = (given: string): boolean => {
    const { callbackSecret } = getDarajaConfig();
    if (!callbackSecret || callbackSecret.length < 16) return devUnsigned;
    return timingSafeEqualStrings(given || '', callbackSecret);
  };

  const platformUrl = (path: string) => {
    const { callbackSecret } = getDarajaConfig();
    const base = publicBase();
    return base ? `${base}${path}/${callbackSecret}` : '';
  };

  const landlordUrls = (doc: MpesaCredentialDoc) => {
    const base = publicBase();
    if (!base) return null;
    const root = `${base}/api/pay`;
    const secret = landlordCallbackSecret(doc.landlordId, doc.callbackVersion);
    return {
      stk: `${root}/stk/${doc.landlordId}/${secret}`,
      confirmation: `${root}/c2b/${doc.landlordId}/${secret}/confirmation`,
      validation: `${root}/c2b/${doc.landlordId}/${secret}/validation`
    };
  };

  const callerLandlordId = (auth?: AuthContext): string | undefined =>
    !auth ? undefined : auth.role === 'landlord' ? auth.userId : (auth.user as Tenant).landlordId;

  // --------------------------------------------------------------- status
  app.get('/api/mpesa/config-status', h(async (req, res) => {
    const auth = req.auth as AuthContext | undefined;
    const c = getDarajaConfig();
    const platform = platformCreds();
    const token = platform ? Boolean((await getDarajaToken(platform)).token) : false;

    // Rent: the caller's OWN landlord (or the landlord themselves).
    const lc = isTestMode() ? {} : await loadRentCreds(callerLandlordId(auth));
    const rent = isTestMode()
      ? { available: true, mode: 'test' as const, environment: 'test', shortcode: '', reason: '' }
      : { available: Boolean(lc.creds), mode: 'landlord' as const, environment: lc.creds?.env || '', shortcode: lc.creds?.partyB || '', reason: lc.creds ? '' : problemText(lc.problem, auth?.role === 'landlord' ? 'landlord' : 'tenant') };

    return res.json({
      testMode: isTestMode(),
      // `configured` etc. describe the PLATFORM shortcode, which is only used for the licence fee.
      configured: c.isConfigured || isTestMode(), environment: isTestMode() ? 'test' : c.env, shortcode: c.shortcode || '',
      hasPasskey: Boolean(c.passkey), hasCallbackUrl: Boolean(c.callbackSecret && publicBase()),
      liveTokenConnected: token,
      rent,
      platformBeneficiary: { phone: process.env.PLATFORM_MPESA_PHONE || '', name: process.env.PLATFORM_ACCOUNT_NAME || 'EstateMaster Kenya' },
      message: isTestMode() ? 'TEST MODE: M-Pesa payments are simulated. No real money moves.'
        : !c.isConfigured ? 'Licence payments by M-Pesa prompt are not configured on this server. Bank and manual channels still work.'
        : token ? `Licence payments connected to Safaricom Daraja (${c.env.toUpperCase()}, shortcode ${c.shortcode}).` : `Licence credentials present but the Daraja handshake failed${platformAuthError() ? `: ${platformAuthError()}` : '.'}`
    });
  }));

  // ------------------------------------------------------------ STK push
  async function startStk(req: ReqLike, res: ResLike, opts: { type: 'rent' | 'subscription'; amount: number; phone: string; accountRef: string; invoice?: Invoice; landlordId?: string; tenantId?: string }) {
    const auth = req.auth as AuthContext;
    if (isTestMode()) {
      // No Safaricom call and no real prompt. The checkout is persisted exactly like a real one and is completed by the
      // poller through the SAME finishCheckout/ledger path, so matching, receipts and duplicate checks all run.
      const testPhone = normalizeKenyanPhone(opts.phone);
      const testCo: Checkout = {
        id: `ws_CO_TEST_${crypto.randomBytes(9).toString('hex')}`, merchantRequestId: `TEST-${crypto.randomBytes(6).toString('hex')}`, type: opts.type,
        landlordId: opts.landlordId, invoiceId: opts.invoice?.id, tenantId: opts.tenantId,
        initiatedBy: auth.userId, initiatedRole: auth.role, phone: testPhone, amount: Math.round(opts.amount), accountRef: opts.accountRef,
        status: 'PENDING', test: true, createdAt: new Date().toISOString()
      };
      await store().set(COLLECTIONS.MPESA_CHECKOUTS, testCo.id, testCo);
      return res.json({
        success: true, pending: true, testMode: true, MerchantRequestID: testCo.merchantRequestId, CheckoutRequestID: testCo.id, ResponseCode: '0',
        ResponseDescription: 'TEST MODE: request accepted (simulated).',
        CustomerMessage: 'TEST MODE: no real M-Pesa prompt is sent. The payment completes automatically in a few seconds. A phone number ending in 0000 simulates a cancelled payment.',
        amount: testCo.amount, phone: testPhone, accountRef: testCo.accountRef
      });
    }

    // Whose shortcode receives this money? Licence -> the platform. Rent -> the invoice's landlord, and nobody else.
    let creds: DarajaCreds | null;
    let callbackUrl = '';
    if (opts.type === 'subscription') {
      creds = platformCreds();
      if (!creds) return res.status(503).json({ error: 'M-Pesa STK is not available right now. Please pay by bank transfer or Paybill and verify the reference.' });
      const cfg = getDarajaConfig();
      callbackUrl = cfg.callbackSecret.length >= 16 ? platformUrl('/api/mpesa/subscription-callback') : '';
      if (!callbackUrl) return res.status(503).json({ error: 'M-Pesa callbacks are not configured on this server.' });
    } else {
      const lc = await loadRentCreds(opts.landlordId);
      if (!lc.creds || !lc.doc) {
        return res.status(409).json({ error: problemText(lc.problem, auth.role === 'landlord' ? 'landlord' : 'tenant'), code: 'LANDLORD_MPESA_NOT_CONNECTED' });
      }
      creds = lc.creds;
      const urls = landlordUrls(lc.doc);
      if (!urls) return res.status(503).json({ error: 'M-Pesa callbacks are not configured on this server.' });
      if (creds.env === 'production' && !urls.stk.startsWith('https://')) return res.status(503).json({ error: 'M-Pesa callbacks need an https:// server address.' });
      callbackUrl = urls.stk;
    }

    const { token, error: tokenError } = await getDarajaToken(creds);
    if (!token) {
      if (creds.source === 'landlord') console.warn(`[mpesa] landlord ${creds.landlordId} credentials failed: ${tokenError}`);
      return res.status(502).json({
        error: creds.source === 'landlord' && auth.role === 'landlord'
          ? `Safaricom did not accept your saved M-Pesa keys. ${tokenError || ''}`.trim()
          : 'Could not reach Safaricom right now. Please try again shortly.'
      });
    }
    const ts = darajaTimestamp();
    const phone = normalizeKenyanPhone(opts.phone);
    const payload = {
      BusinessShortCode: creds.shortcode, Password: stkPassword(creds, ts), Timestamp: ts,
      TransactionType: creds.transactionType, Amount: Math.max(1, Math.round(opts.amount)), PartyA: phone, PartyB: creds.partyB, PhoneNumber: phone,
      CallBackURL: callbackUrl,
      AccountReference: opts.accountRef.replace(/[^A-Za-z0-9\-]/g, '').slice(0, 12) || 'EstateMaster',
      TransactionDesc: opts.type === 'subscription' ? 'Licence' : 'Rent'
    };
    let data: any;
    try {
      const r = await timedFetch(`${creds.baseUrl}/mpesa/stkpush/v1/processrequest`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
      data = await r.json().catch(() => ({}));
      if (!r.ok || String(data.ResponseCode) !== '0') {
        console.warn('[mpesa] STK rejected:', JSON.stringify(data).slice(0, 300));
        return res.status(400).json({ error: String(data?.errorMessage || data?.ResponseDescription || 'Safaricom rejected the request. Check the phone number and try again.').slice(0, 200) });
      }
    } catch (e: any) {
      return res.status(502).json({ error: 'Safaricom did not respond in time. Please try again.' });
    }
    const co: Checkout = {
      id: data.CheckoutRequestID, merchantRequestId: data.MerchantRequestID, type: opts.type,
      landlordId: opts.landlordId, invoiceId: opts.invoice?.id, tenantId: opts.tenantId,
      initiatedBy: auth.userId, initiatedRole: auth.role, phone, amount: Math.round(opts.amount), accountRef: opts.accountRef,
      credentialSource: creds.source, environment: creds.env,
      status: 'PENDING', createdAt: new Date().toISOString()
    };
    await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
    return res.json({
      success: true, pending: true, MerchantRequestID: co.merchantRequestId, CheckoutRequestID: co.id, ResponseCode: '0',
      ResponseDescription: data.ResponseDescription, CustomerMessage: data.CustomerMessage || `A payment prompt was sent to ${phone}. Enter your M-Pesa PIN to approve.`,
      amount: co.amount, phone, accountRef: co.accountRef
    });
  }

  const stkLimiter = rateLimit({ name: 'stk', max: 10, windowMs: 10 * 60_000, key: (r) => r.auth?.userId || clientIp(r) });

  app.post('/api/mpesa/subscription-stk-push', requireLandlord as any, stkLimiter, h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const phone = str(body(req).phone, 30);
    if (!isValidKenyanPhone(phone)) return res.status(400).json({ error: 'Enter a valid Safaricom number (e.g. 0712 345 678).' });
    // The amount is fixed server-side; whatever the client sends is ignored.
    return startStk(req, res, { type: 'subscription', amount: PLATFORM_SUBSCRIPTION_AMOUNT, phone, accountRef: `SUB-${auth.userId.replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase()}`, landlordId: auth.userId });
  }));

  app.post('/api/mpesa/stk-push', stkLimiter, h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const b = body(req);
    const phone = str(b.phone, 30);
    if (!isValidKenyanPhone(phone)) return res.status(400).json({ error: 'Enter a valid Safaricom number (e.g. 0712 345 678).' });
    const inv = await store().get<Invoice>(COLLECTIONS.INVOICES, str(b.invoiceId, 80));
    const owns = inv && (auth.role === 'tenant' ? inv.tenantId === auth.userId : inv.landlordId === auth.userId);
    if (!inv || !owns) return res.status(404).json({ error: 'Invoice not found.' });
    const due = remainingBalance(inv);
    if (due <= 0) return res.status(409).json({ error: 'This invoice is already settled.' });
    const amount = b.amount === undefined ? due : num(b.amount, NaN);
    if (!(amount >= 1) || amount > due + 0.5) return res.status(400).json({ error: `Enter an amount between KSh 1 and KSh ${due.toLocaleString()}.` });
    return startStk(req, res, { type: 'rent', amount, phone, accountRef: inv.paymentReference || inv.unitNumber || 'Rent', invoice: inv, landlordId: inv.landlordId, tenantId: inv.tenantId });
  }));

  // ------------------------------------------------- finishing a checkout
  async function finishCheckout(co: Checkout, receipt: string, source: 'callback' | 'query' | 'test'): Promise<Checkout> {
    const reference = receipt || `STK-${co.id}`;
    const sandbox = source !== 'test' && co.environment === 'sandbox';
    if (co.type === 'subscription') {
      const r = await activateSubscription(co.landlordId!, reference, co.amount);
      co.status = r.status === 'underpaid' ? 'FAILED' : 'COMPLETED';
      co.receiptCode = reference;
      co.resultDesc = r.status === 'activated' || r.status === 'duplicate' ? (source === 'test' ? 'TEST MODE: subscription activated (simulated payment).' : 'Subscription activated.') : 'Amount received was below the subscription fee.';
      if (r.status === 'activated' && r.landlord && deps.onSubscriptionActivated) deps.onSubscriptionActivated(r.landlord, { bank: 'mpesa', reference } as any).catch(() => undefined);
    } else {
      const inv = await store().get<Invoice>(COLLECTIONS.INVOICES, co.invoiceId || '');
      if (!inv) { co.status = 'FAILED'; co.resultDesc = 'Invoice no longer exists.'; return co; }
      // The landlord who owns the invoice must be the one whose credentials took the money.
      if (co.landlordId && inv.landlordId !== co.landlordId) { co.status = 'FAILED'; co.resultDesc = 'Invoice ownership changed.'; await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co); return co; }
      const txn: NormalizedBankTxn = {
        bank: 'mpesa', reference, amount: co.amount, currency: 'KES', direction: 'credit', status: 'success', channel: 'MPESA',
        narration: `${source === 'test' ? 'TEST MODE ' : sandbox ? 'SANDBOX ' : ''}M-Pesa STK ${co.accountRef}`, customerReference: co.accountRef, payerPhone: co.phone, transactionDate: new Date().toISOString(),
        origin: source === 'test' ? 'test' : sandbox ? 'sandbox' : source === 'callback' ? 'daraja' : 'api-query'
      };
      const r = await processInboundTransaction(txn, { kind: 'post', invoiceId: inv.id, method: 'invoice-reference', confidence: 100 },
        source === 'test'
          ? { verifiedVia: 'test-mode', signatureVerified: false, notes: 'TEST MODE: simulated M-Pesa payment. No real money was received.' }
          : sandbox
            ? { verifiedVia: 'mpesa-sandbox', signatureVerified: true, notes: 'SAFARICOM SANDBOX: simulated M-Pesa payment. No real money was received.' }
            : { verifiedVia: 'mpesa-daraja', signatureVerified: true });
      co.receiptCode = reference;
      if (r.outcome === 'posted' && r.payment) { co.status = 'COMPLETED'; co.paymentId = r.payment.id; co.resultDesc = r.reason; deps.onPaymentPosted(r.payment, r.invoice).catch(() => undefined); }
      else if (r.outcome === 'duplicate') { co.status = 'COMPLETED'; co.paymentId = r.existingPayment?.id; co.resultDesc = 'Already recorded.'; }
      else { co.status = 'COMPLETED'; co.resultDesc = `Payment received and queued for your landlord: ${r.reason}`; }
    }
    await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
    return co;
  }

  /** `scope` is set for a landlord's own callback URL: the checkout must belong to that landlord and used their credentials. */
  async function handleStkCallback(req: ReqLike, res: ResLike, expectType: 'rent' | 'subscription', scope?: { landlordId: string }) {
    const ok = (extra = '') => res.status(200).json({ ResultCode: 0, ResultDesc: `Accepted${extra}` });
    let authentic = false;
    if (scope) {
      const doc = await getCredentialDoc(scope.landlordId);
      authentic = Boolean(doc && callbackSecretMatches(scope.landlordId, doc.callbackVersion, String((req as any).params?.secret || '')));
    } else {
      authentic = secretOk(String((req as any).params?.secret || ''));
    }
    if (!authentic) {
      await writeWebhookAudit({ provider: 'mpesa', outcome: 'rejected-auth', ip: clientIp(req) });
      await deps.audit('SUSPICIOUS_ACTIVITY', 'HIGH', 'M-Pesa callback with bad/missing secret', req, 'system', undefined, 'system').catch(() => undefined);
      return res.status(403).json({ error: 'Forbidden' });
    }
    const cb = (req as any).body?.Body?.stkCallback;
    const id = typeof cb?.CheckoutRequestID === 'string' ? cb.CheckoutRequestID : '';
    const co = id ? await store().get<Checkout>(COLLECTIONS.MPESA_CHECKOUTS, id) : undefined;
    const belongs = co && (scope ? co.credentialSource === 'landlord' && co.landlordId === scope.landlordId : co.credentialSource !== 'landlord');
    if (!co || !belongs || co.type !== expectType) { await writeWebhookAudit({ provider: 'mpesa', outcome: 'unknown-checkout', ip: clientIp(req), detail: id.slice(0, 40) }); return ok(); }
    if (co.status !== 'PENDING') return ok(); // replay

    if (Number(cb.ResultCode) !== 0) {
      co.status = 'FAILED'; co.resultDesc = String(cb.ResultDesc || 'Payment was not completed.').slice(0, 200);
      await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
      return ok();
    }

    let txn: NormalizedBankTxn;
    try { txn = normalizeMpesaStk(cb, co.accountRef); } catch (e) { await writeWebhookAudit({ provider: 'mpesa', outcome: 'rejected-payload', ip: clientIp(req) }); return ok(); }
    if (Math.abs(txn.amount - co.amount) > 0.5 || (txn.payerPhone && txn.payerPhone !== co.phone)) {
      await writeWebhookAudit({ provider: 'mpesa', reference: txn.reference, outcome: 'rejected-mismatch', amount: txn.amount, ip: clientIp(req), detail: `expected ${co.amount}/${co.phone}` });
      await deps.audit('SUSPICIOUS_ACTIVITY', 'HIGH', `M-Pesa callback amount/phone mismatch for ${co.id}`, req, 'system', undefined, 'system').catch(() => undefined);
      co.status = 'FAILED'; co.resultDesc = 'Confirmation did not match the request.';
      await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
      return ok();
    }
    // Do not trust the callback alone: ask Daraja, with the credentials that started this payment.
    const creds = await credsForCheckout(co);
    const q = creds ? await stkQuery(creds, co.id) : { state: 'unknown' as const, desc: 'Credentials unavailable' };
    if (q.state === 'success') { await finishCheckout(co, txn.reference, 'callback'); return ok(); }
    if (q.state === 'failed') { co.status = 'FAILED'; co.resultDesc = q.desc; await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co); return ok(); }
    co.callbackSucceeded = true; co.callbackReceipt = txn.reference;
    await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
    return ok();
  }

  const cbLimiter = rateLimit({ name: 'mpesa-cb', max: 300, windowMs: 60_000 });
  app.post('/api/mpesa/callback/:secret', cbLimiter, h((req, res) => handleStkCallback(req, res, 'rent')));
  app.post('/api/payments/callback/:secret', cbLimiter, h((req, res) => handleStkCallback(req, res, 'rent')));
  app.post('/api/mpesa/subscription-callback/:secret', cbLimiter, h((req, res) => handleStkCallback(req, res, 'subscription')));
  // A landlord's own prompt confirmations.
  app.post('/api/pay/stk/:landlordId/:secret', cbLimiter, h((req, res) => handleStkCallback(req, res, 'rent', { landlordId: String((req as any).params?.landlordId || '') })));

  // ----------------------------------------------------------- C2B (paybill / till)
  app.post('/api/mpesa/c2b/validation/:secret', cbLimiter, h(async (req, res) => {
    if (!secretOk(String((req as any).params?.secret || ''))) return res.status(403).json({ error: 'Forbidden' });
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }));
  app.post('/api/mpesa/c2b/confirmation/:secret', cbLimiter, h(async (req, res) => {
    const ip = clientIp(req);
    if (!secretOk(String((req as any).params?.secret || ''))) {
      await writeWebhookAudit({ provider: 'mpesa-c2b', outcome: 'rejected-auth', ip });
      return res.status(403).json({ error: 'Forbidden' });
    }
    let txn: NormalizedBankTxn;
    try { txn = normalizeMpesaC2B((req as any).body); } catch (e) {
      await writeWebhookAudit({ provider: 'mpesa-c2b', outcome: 'rejected-payload', ip, detail: e instanceof PayloadError ? e.message : 'bad payload' });
      return res.status(400).json({ ResultCode: 1, ResultDesc: 'Invalid payload' });
    }
    try {
      const outcome = await routeInboundCredit(txn, deps, { ip, authMethods: ['secret-path'], signatureVerified: true, req });
      return res.json({ ResultCode: 0, ResultDesc: outcome });
    } catch (e: any) {
      console.error('[mpesa-c2b] processing error:', e?.message || e);
      return res.status(500).json({ ResultCode: 1, ResultDesc: 'Temporary error' }); // Safaricom retries; the ledger is idempotent
    }
  }));

  /** Looks up the landlord from the URL and checks the derived secret. Never reveals which part was wrong. */
  async function landlordC2bAuth(req: ReqLike): Promise<MpesaCredentialDoc | null> {
    const landlordId = String((req as any).params?.landlordId || '');
    const doc = landlordId ? await getCredentialDoc(landlordId) : undefined;
    return doc && callbackSecretMatches(landlordId, doc.callbackVersion, String((req as any).params?.secret || '')) ? doc : null;
  }

  app.post('/api/pay/c2b/:landlordId/:secret/validation', cbLimiter, h(async (req, res) => {
    if (!(await landlordC2bAuth(req))) return res.status(403).json({ error: 'Forbidden' });
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }));
  app.post('/api/pay/c2b/:landlordId/:secret/confirmation', cbLimiter, h(async (req, res) => {
    const ip = clientIp(req);
    const doc = await landlordC2bAuth(req);
    if (!doc) {
      await writeWebhookAudit({ provider: 'mpesa-c2b', outcome: 'rejected-auth', ip });
      return res.status(403).json({ error: 'Forbidden' });
    }
    let txn: NormalizedBankTxn;
    try { txn = normalizeMpesaC2B((req as any).body); } catch (e) {
      await writeWebhookAudit({ provider: 'mpesa-c2b', outcome: 'rejected-payload', ip, detail: e instanceof PayloadError ? e.message : 'bad payload' });
      return res.status(400).json({ ResultCode: 1, ResultDesc: 'Invalid payload' });
    }
    // The credited number must be this landlord's own. Anything else is refused and logged, never matched.
    const credited = digitsOnly(txn.creditAccount);
    if (!credited || (credited !== doc.partyB && credited !== doc.shortcode)) {
      await writeWebhookAudit({ provider: 'mpesa-c2b', reference: txn.reference, outcome: 'rejected-mismatch', amount: txn.amount, ip, detail: `landlord ${doc.landlordId} expected ${doc.partyB}, got ${credited || 'none'}` });
      return res.json({ ResultCode: 0, ResultDesc: 'Accepted' }); // acknowledge so Safaricom stops retrying; nothing is posted
    }
    txn.creditAccount = doc.partyB;
    if (doc.environment === 'sandbox') txn.origin = 'sandbox';
    try {
      const outcome = await routeInboundCredit(txn, deps, { ip, authMethods: ['secret-path'], signatureVerified: true, req, ownerLandlordId: doc.landlordId });
      return res.json({ ResultCode: 0, ResultDesc: outcome });
    } catch (e: any) {
      console.error('[mpesa-c2b] processing error:', e?.message || e);
      return res.status(500).json({ ResultCode: 1, ResultDesc: 'Temporary error' });
    }
  }));

  // --------------------------------------------------------------- polling
  app.get('/api/mpesa/query/:checkoutRequestId', rateLimit({ name: 'stk-poll', max: 90, windowMs: 60_000, key: (r) => r.auth?.userId || clientIp(r) }), h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const co = await store().get<Checkout>(COLLECTIONS.MPESA_CHECKOUTS, String((req as any).params.checkoutRequestId));
    const mine = co && (co.initiatedBy === auth.userId || (co.landlordId === auth.userId && auth.role === 'landlord'));
    if (!co || !mine) return res.status(404).json({ error: 'Payment request not found.' });

    if (co.status === 'PENDING' && co.test) {
      const testAge = Date.now() - new Date(co.createdAt).getTime();
      if (!isTestMode()) {
        co.status = 'FAILED'; co.resultDesc = 'Test mode was switched off, so this simulated payment was cancelled.';
        await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
      } else if (testAge > 3000) {
        if (/0000$/.test(co.phone)) {
          co.status = 'FAILED'; co.resultDesc = 'TEST MODE: the payment was cancelled on the phone (simulated).';
          await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
        } else {
          await finishCheckout(co, `TST${crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 7)}`, 'test');
        }
      }
    } else if (co.status === 'PENDING') {
      const age = Date.now() - new Date(co.createdAt).getTime();
      const sinceQuery = co.lastQueryAt ? Date.now() - new Date(co.lastQueryAt).getTime() : Infinity;
      if (age > 8000 && sinceQuery > 6000) {
        co.lastQueryAt = new Date().toISOString();
        const creds = await credsForCheckout(co);
        const q = creds ? await stkQuery(creds, co.id) : { state: 'unknown' as const };
        if (q.state === 'success') await finishCheckout(co, co.callbackReceipt || '', 'query');
        else if (q.state === 'failed') { co.status = 'FAILED'; co.resultDesc = (q as any).desc; await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co); }
        else await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
      }
      if (co.status === 'PENDING' && Date.now() - new Date(co.createdAt).getTime() > 5 * 60_000 && !co.callbackSucceeded) {
        co.status = 'FAILED'; co.resultDesc = 'The request timed out. If money left your account it will be applied automatically; otherwise try again.';
        await store().set(COLLECTIONS.MPESA_CHECKOUTS, co.id, co);
      }
    }
    const payment = co.paymentId ? await store().get<Payment>(COLLECTIONS.PAYMENTS, co.paymentId) : undefined;
    return res.json({ checkoutRequestId: co.id, status: co.status, resultDesc: co.resultDesc, receiptCode: co.receiptCode, payment, amount: co.amount, phone: co.phone.replace(/^(\d{4})\d+(\d{2})$/, '$1*****$2'), message: co.resultDesc });
  }));

  // Landlord helper: has this M-Pesa code already reached the ledger?
  app.post('/api/mpesa/verify-receipt', requireLandlord as any, rateLimit({ name: 'mpesa-verify', max: 30, windowMs: 10 * 60_000, key: (r) => r.auth?.userId || clientIp(r) }), h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const code = str(body(req).receiptCode, 40).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 8) return res.status(400).json({ error: 'Enter the M-Pesa confirmation code exactly as in the SMS.' });
    const claim: any = await store().get(COLLECTIONS.REF_CLAIMS, `ref-${refKey(code)}`);
    if (!claim) return res.status(404).json({ error: 'This code has not reached EstateMaster yet. M-Pesa confirmations arrive automatically within a minute; if you have confirmed it on your M-Pesa statement you can record it manually.' });
    if (claim.landlordId && claim.landlordId !== auth.userId) return res.status(409).json({ error: 'This code has already been used.' });
    const payment = claim.paymentId ? await store().get<Payment>(COLLECTIONS.PAYMENTS, claim.paymentId) : undefined;
    return res.json({ success: true, message: claim.status === 'posted' ? 'Verified: this payment is already on your ledger.' : 'The deposit was received and is waiting in your unaccounted queue.', payment, status: claim.status });
  }));

  // =========================================================================================
  // A landlord's own M-Pesa collection account (Paybill / Till + their Daraja keys)
  // =========================================================================================
  const connectionView = (doc: MpesaCredentialDoc | undefined, problem?: CredProblem) => {
    const urls = doc ? landlordUrls(doc) : null;
    return {
      testMode: isTestMode(),
      connected: Boolean(doc) && !problem,
      problem: problem || undefined,
      problemMessage: problem ? problemText(problem, 'landlord') : undefined,
      environment: doc?.environment, kind: doc?.kind, shortcode: doc?.shortcode, partyB: doc?.partyB,
      keyHint: doc?.keyHint, verifiedAt: doc?.verifiedAt, updatedAt: doc?.updatedAt,
      c2bRegisteredAt: doc?.c2bRegisteredAt, c2bError: doc?.c2bError,
      callbacksReady: Boolean(urls),
      // Shown to the owner only, for registering the confirmation URL by hand in the Daraja portal.
      urls: doc && urls ? urls : undefined
    };
  };

  /** Same re-authentication the app already asks for when payout details change. */
  async function reauthenticate(req: ReqLike, landlord: Landlord, b: Record<string, any>, what: string): Promise<{ ok: true; method: string } | { ok: false; status: number; payload: Record<string, unknown> }> {
    const pw = typeof b.confirmationPassword === 'string' ? b.confirmationPassword : '';
    const otp = str(b.otp, 12), challengeId = str(b.challengeId, 200);
    if (otp && challengeId) {
      const r = await verifyChallenge(challengeId, otp, 'financial');
      if (!r.ok || r.rec.userId !== landlord.id) {
        await logSecurityEvent('UNAUTHORIZED_PAYMENT_DETAILS_CHANGE_ATTEMPT', 'HIGH', `Bad/expired code while ${what}`, req, landlord.email, landlord.id, 'landlord');
        return { ok: false, status: 403, payload: { error: 'Security verification failed: invalid or expired code. Nothing was changed.', requiresVerification: true, invalidOtp: true } };
      }
      return { ok: true, method: 'Emailed one-time code' };
    }
    if (pw && !landlord.twoFactorEnabled) {
      const v = await verifyPasswordCredential(pw, landlord);
      if (!v.valid) {
        await logSecurityEvent('UNAUTHORIZED_PAYMENT_DETAILS_CHANGE_ATTEMPT', 'HIGH', `Wrong password while ${what}`, req, landlord.email, landlord.id, 'landlord');
        return { ok: false, status: 403, payload: { error: 'Security verification failed: incorrect password. Nothing was changed.', requiresVerification: true, incorrectPassword: true } };
      }
      return { ok: true, method: 'Password re-authentication' };
    }
    return {
      ok: false, status: 403,
      payload: {
        error: landlord.twoFactorEnabled ? 'This change requires the one-time code sent to your email.' : 'This change requires your password or an emailed one-time code.',
        requiresVerification: true, landlordEmailMasked: maskEmail(landlord.email)
      }
    };
  }

  async function recordConnectionChange(req: ReqLike, landlord: Landlord, method: string, action: string, summary: string) {
    const entry: FinancialAuditEntry = {
      id: newId('fin'), timestamp: new Date().toISOString(), verifiedMethod: method, action,
      changedFields: ['mpesaDarajaCredentials'], ipAddress: clientIp(req), summary
    };
    await store().update(COLLECTIONS.LANDLORDS, landlord.id, {
      financialAuditTrail: [entry, ...(landlord.financialAuditTrail || [])].slice(0, 100),
      lastFinancialUpdateAt: entry.timestamp, lastFinancialUpdatedBy: landlord.email
    });
    await logSecurityEvent('BANK_DETAILS_MODIFIED', 'HIGH', `${action}: ${summary} via ${method}`, req, landlord.email, landlord.id, 'landlord');
    dispatchSystemEmail({
      recipientEmail: landlord.email, recipientName: landlord.name, landlordId: landlord.id,
      subject: 'Security alert: M-Pesa collection settings changed', emailType: 'Security Alert', prefix: 'SEC', sensitive: true,
      bodyHtml: `<p>Hello <strong>${escapeHtml(landlord.name)}</strong>,</p>
        <p>${escapeHtml(action)}: ${escapeHtml(summary)}. Verified with <strong>${escapeHtml(method)}</strong>. IP: ${escapeHtml(clientIp(req))}.</p>
        <p style="color:#b91c1c"><strong>If this was not you, change your password and contact support immediately.</strong> Rent paid by M-Pesa prompt goes to the account connected here.</p>`
    }).catch(() => undefined);
  }

  const connLimiter = rateLimit({ name: 'mpesa-conn', max: 10, windowMs: 60 * 60_000, key: (r) => r.auth?.userId || clientIp(r) });

  app.get('/api/mpesa/my-connection', requireLandlord as any, h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const lc = await loadRentCreds(auth.userId);
    return res.json(connectionView(lc.doc || (await getCredentialDoc(auth.userId)), lc.problem === 'not-connected' ? undefined : lc.problem));
  }));

  /** Asks for the one-time code used to confirm a change (same code flow as payout details). */
  app.post('/api/mpesa/my-connection/request-code', requireLandlord as any, rateLimit({ name: 'mpesa-conn-otp', max: 5, windowMs: 10 * 60_000, key: (r) => r.auth?.userId || clientIp(r) }), h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const ch = await createChallenge({ kind: 'financial', user: auth.user, role: 'landlord', action: 'financial-update' });
    const ok = await sendOtpEmail({ to: auth.user.email, name: (auth.user as Landlord).name, otp: ch.otp, purpose: 'changing your M-Pesa collection settings', landlordId: auth.userId });
    if (!ok && process.env.NODE_ENV === 'production') return res.status(503).json({ error: 'We could not send your code right now. Please try again shortly.' });
    return res.json({ challengeId: ch.handle, emailMasked: maskEmail(auth.user.email), message: `A code was sent to ${maskEmail(auth.user.email)}.` });
  }));

  app.post('/api/mpesa/my-connection', requireLandlord as any, connLimiter, h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const landlord = auth.user as Landlord;
    const b = body(req);

    const environment: DarajaEnv | null = b.environment === 'production' ? 'production' : b.environment === 'sandbox' ? 'sandbox' : null;
    if (!environment) return res.status(400).json({ error: 'Choose Sandbox (testing) or Production (real money).' });
    if (environment === 'production' && isTestMode()) return res.status(409).json({ error: 'This server is in payment TEST MODE, so live M-Pesa keys cannot be connected.' });
    const kind: 'paybill' | 'till' | null = b.kind === 'till' ? 'till' : b.kind === 'paybill' ? 'paybill' : null;
    if (!kind) return res.status(400).json({ error: 'Choose Paybill or Till.' });

    const tillNumber = kind === 'till' ? digitsOnly(b.tillNumber) : '';
    const shortcode = kind === 'till' ? (digitsOnly(b.shortcode) || tillNumber) : digitsOnly(b.shortcode);
    const numberOk = (v: string) => /^\d{5,7}$/.test(v);
    if (!numberOk(shortcode) || (kind === 'till' && !numberOk(tillNumber))) {
      return res.status(400).json({ error: kind === 'till' ? 'Enter your Till number and your store/head-office number (5-7 digits each; if you only have one number, leave the store number empty).' : 'Enter your Paybill number (5-7 digits).' });
    }
    const partyB = kind === 'till' ? tillNumber : shortcode;

    // The connected number must be the one tenants are shown, so rent cannot be taken into one account while another is displayed.
    const profileNumber = kind === 'till' ? digitsOnly(landlord.mpesaTillNumber) : digitsOnly(landlord.mpesaPaybill);
    if (profileNumber !== partyB) {
      return res.status(400).json({ error: profileNumber
        ? `Your profile shows ${kind === 'till' ? 'Till' : 'Paybill'} ${profileNumber}, but you are connecting ${partyB}. Make them the same (Profile > Payout details) and try again.`
        : `Save your ${kind === 'till' ? 'Till' : 'Paybill'} number ${partyB} under Profile > Payout details first, then connect it here.` });
    }

    const secret = (v: unknown) => (typeof v === 'string' && /^[\x21-\x7e]{8,300}$/.test(v.trim()) ? v.trim() : '');
    const consumerKey = secret(b.consumerKey), consumerSecret = secret(b.consumerSecret), passkey = secret(b.passkey);
    if (!consumerKey || !consumerSecret || !passkey) return res.status(400).json({ error: 'Enter the Consumer Key, Consumer Secret and Passkey from your Safaricom Daraja app (no spaces).' });

    // Two landlords can never collect into the same number.
    const clash = (await store().where<MpesaCredentialDoc>(COLLECTIONS.MPESA_CREDENTIALS, 'partyB', partyB)).find((d) => d.landlordId !== auth.userId);
    if (clash) return res.status(409).json({ error: `${kind === 'till' ? 'That Till' : 'That Paybill'} is already connected to another account. Contact support if it is yours.` });

    const re = await reauthenticate(req, landlord, b, 'connecting M-Pesa collection credentials');
    if (!re.ok) return res.status(re.status).json(re.payload);

    // Proof the keys are real before anything is stored.
    const candidate: DarajaCreds = { source: 'landlord', landlordId: landlord.id, consumerKey, consumerSecret, passkey, shortcode, partyB, transactionType: kind === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline', env: environment, baseUrl: baseUrlFor(environment) };
    const probe = await getDarajaToken(candidate);
    if (!probe.token) return res.status(400).json({ error: probe.error || 'Safaricom did not accept these keys. Nothing was saved.' });

    const existing = await getCredentialDoc(landlord.id);
    const now = new Date().toISOString();
    const sameNumber = existing && existing.partyB === partyB && existing.environment === environment;
    const doc: MpesaCredentialDoc = {
      id: landlord.id, landlordId: landlord.id, environment, kind, shortcode, partyB, transactionType: candidate.transactionType,
      ...sealCredentialDoc(landlord.id, { consumerKey, consumerSecret, passkey }),
      callbackVersion: existing?.callbackVersion || 1,
      verifiedAt: now,
      c2bRegisteredAt: sameNumber ? existing?.c2bRegisteredAt : undefined,
      createdAt: existing?.createdAt || now, updatedAt: now, updatedBy: landlord.email
    };
    await store().set(COLLECTIONS.MPESA_CREDENTIALS, landlord.id, doc as any);
    await recordConnectionChange(req, landlord, re.method, existing ? 'M-Pesa collection account updated' : 'M-Pesa collection account connected', `${kind === 'till' ? 'Till' : 'Paybill'} ${partyB} (${environment})`);
    return res.json(connectionView(doc));
  }));

  app.post('/api/mpesa/my-connection/disconnect', requireLandlord as any, connLimiter, h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const landlord = auth.user as Landlord;
    const doc = await getCredentialDoc(landlord.id);
    if (!doc) return res.json(connectionView(undefined));
    const re = await reauthenticate(req, landlord, body(req), 'disconnecting M-Pesa collection credentials');
    if (!re.ok) return res.status(re.status).json(re.payload);
    await store().delete(COLLECTIONS.MPESA_CREDENTIALS, landlord.id);
    await recordConnectionChange(req, landlord, re.method, 'M-Pesa collection account disconnected', `${doc.kind === 'till' ? 'Till' : 'Paybill'} ${doc.partyB}`);
    return res.json(connectionView(undefined));
  }));

  /** Tells Safaricom to send this landlord's paybill/till confirmations to EstateMaster (so manual payments are matched too). */
  app.post('/api/mpesa/my-connection/register-c2b', requireLandlord as any, rateLimit({ name: 'mpesa-c2b-reg', max: 6, windowMs: 60 * 60_000, key: (r) => r.auth?.userId || clientIp(r) }), h(async (req, res) => {
    const auth = req.auth as AuthContext;
    const lc = await loadRentCreds(auth.userId);
    if (!lc.creds || !lc.doc) return res.status(409).json({ error: problemText(lc.problem, 'landlord') });
    const urls = landlordUrls(lc.doc);
    if (!urls) return res.status(503).json({ error: 'This server has no public address configured (APP_URL), so Safaricom cannot be told where to send confirmations.' });
    if (lc.creds.env === 'production' && !urls.confirmation.startsWith('https://')) return res.status(503).json({ error: 'Production confirmations need an https:// server address.' });
    const { token, error } = await getDarajaToken(lc.creds);
    if (!token) return res.status(502).json({ error: error || 'Could not reach Safaricom.' });
    let data: any = {};
    try {
      const path = lc.creds.env === 'production' ? '/mpesa/c2b/v2/registerurl' : '/mpesa/c2b/v1/registerurl';
      const r = await timedFetch(`${lc.creds.baseUrl}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ShortCode: lc.doc.shortcode, ResponseType: 'Completed', ConfirmationURL: urls.confirmation, ValidationURL: urls.validation })
      });
      data = await r.json().catch(() => ({}));
      const okResp = r.ok && (String(data.ResponseCode ?? '0') === '0' || /success/i.test(String(data.ResponseDescription || '')));
      if (!okResp) {
        const msg = String(data?.errorMessage || data?.ResponseDescription || 'Safaricom did not accept the confirmation address.').slice(0, 200);
        await store().update(COLLECTIONS.MPESA_CREDENTIALS, auth.userId, { c2bError: msg });
        return res.status(400).json({ error: msg });
      }
    } catch {
      return res.status(502).json({ error: 'Safaricom did not respond in time. Please try again.' });
    }
    await store().update(COLLECTIONS.MPESA_CREDENTIALS, auth.userId, { c2bRegisteredAt: new Date().toISOString(), c2bError: DELETE_FIELD as any });
    return res.json(connectionView(await getCredentialDoc(auth.userId)));
  }));
}
