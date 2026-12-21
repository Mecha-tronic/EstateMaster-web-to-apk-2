/**
 * Receipts & statements: PDF generation, signed download links, e-mail dispatch.
 * Only COMPLETED payments count towards statements/cumulative totals (reversed payments are excluded).
 */
import { getStore } from './store.js';
import { COLLECTIONS } from './db.js';
import { signLink } from './auth.js';
import { dispatchSystemEmail } from './mailer.js';
import { receiptEmailHtml } from './templates.js';
import { generateReceiptPdf, generateStatementPdf, type AccountPosition } from '../lib/pdfReceiptStatement.js';
import { calculateTenantArrears, type TenantArrearsSummary } from '../lib/arrears.js';
import { generateSerial } from '../lib/security.js';
import type { Invoice, Landlord, Payment, Tenant } from '../types.js';

/** Public address of this server, used in links inside e-mails. Render provides RENDER_EXTERNAL_URL automatically. */
export function appBaseUrl(): string {
  return (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/$/, '');
}

const VERIFIED_LABEL: Record<string, string> = {
  'bank-webhook': 'Bank notification (real-time)',
  'bank-api-query': 'Bank transaction query (API)',
  'mpesa-daraja': 'Safaricom M-Pesa (Daraja)',
  'statement-reconciliation': 'Bank statement reconciliation (landlord-supplied)',
  'manual-landlord': 'Recorded by landlord (not bank-verified)',
  'test-mode': 'TEST MODE - simulated payment, no real money was received',
  'mpesa-sandbox': 'SAFARICOM SANDBOX - simulated payment, no real money was received'
};

/** Human-readable audit lines printed on receipts (PDF + e-mail + UI use the same facts). */
export function paymentAuditLines(p: Payment): string[] {
  const a = p.bankAudit;
  if (!a) {
    return p.verificationSource === 'manual-landlord'
      ? ['Recorded manually by the landlord. This entry has not been confirmed by a bank or M-Pesa feed.']
      : [];
  }
  const lines = [
    `Rail: ${String(a.bank || '').toUpperCase()}${a.channel ? ` (${a.channel})` : ''}    Bank reference: ${a.bankReference}`,
    `Verified via: ${VERIFIED_LABEL[a.verifiedVia] || a.verifiedVia}${a.signatureVerified ? ' - bank signature verified' : ''}`,
    `Matched to invoice by: ${a.matchMethod || 'n/a'}${a.matchConfidence != null ? ` (${a.matchConfidence}% confidence)` : ''}`
  ];
  if (a.payerName || a.payerPhoneMasked) lines.push(`Payer: ${[a.payerName, a.payerPhoneMasked].filter(Boolean).join(' / ')}`);
  if (a.accountMasked) lines.push(`Credited account: ${a.accountMasked}`);
  lines.push(`Bank received: ${a.receivedAt ? new Date(a.receivedAt).toLocaleString('en-KE') : 'n/a'}    Verified: ${a.verifiedAt ? new Date(a.verifiedAt).toLocaleString('en-KE') : 'n/a'}`);
  return lines;
}

export function signedReceiptPath(paymentId: string, ttlMs?: number): string {
  const { exp, sig } = signLink(`receipt:${paymentId}`, ttlMs);
  return `/api/payments/${encodeURIComponent(paymentId)}/receipt-pdf?exp=${exp}&sig=${sig}`;
}
export function signedStatementPath(tenantId: string, paymentId?: string, ttlMs?: number): string {
  const { exp, sig } = signLink(`statement:${tenantId}`, ttlMs);
  return `/api/tenants/${encodeURIComponent(tenantId)}/statement-pdf?${paymentId ? `paymentId=${encodeURIComponent(paymentId)}&` : ''}exp=${exp}&sig=${sig}`;
}

async function tenantHistory(tenantId: string): Promise<Payment[]> {
  const rows = await getStore().where<Payment>(COLLECTIONS.PAYMENTS, 'tenantId', tenantId);
  return rows
    .filter((p) => p.status === 'Completed')
    .sort((a, b) => new Date(a.paymentDate).getTime() - new Date(b.paymentDate).getTime());
}

/** Everything known about a tenant's account right now: completed payments, invoices and the arrears worked out from them. */
export interface TenantLedger {
  tenant?: Tenant;
  landlord?: Landlord;
  history: Payment[];
  cumulative: number;
  summary?: TenantArrearsSummary;
  position?: AccountPosition;
}

export async function loadTenantLedger(tenantId: string | undefined, landlordId: string | undefined, fallbackPayment?: Payment): Promise<TenantLedger> {
  const store = getStore();
  const tenant = tenantId ? await store.get<Tenant>(COLLECTIONS.TENANTS, tenantId) : undefined;
  const landlord = landlordId ? await store.get<Landlord>(COLLECTIONS.LANDLORDS, landlordId) : undefined;
  const history = tenantId ? await tenantHistory(tenantId) : fallbackPayment ? [fallbackPayment] : [];
  const cumulative = history.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  let summary: TenantArrearsSummary | undefined;
  let position: AccountPosition | undefined;
  if (tenant) {
    const invoices = await store.where<Invoice>(COLLECTIONS.INVOICES, 'tenantId', tenant.id);
    summary = calculateTenantArrears(tenant, invoices, history);
    position = {
      arrears: Math.max(0, summary.totalArrears), credit: Math.max(0, summary.totalOverpaid),
      totalInvoiced: summary.totalInvoiced, totalPaid: summary.totalPaid, asAt: new Date().toISOString()
    };
  }
  return { tenant, landlord, history, cumulative, summary, position };
}

function partyOf(ledger: TenantLedger, fallback: { tenantName?: string; tenantEmail?: string; unitNumber?: string; propertyName?: string }) {
  const { tenant, landlord } = ledger;
  return {
    companyName: landlord?.companyName || landlord?.name,
    landlordName: landlord?.name, landlordPhone: landlord?.phone, landlordEmail: landlord?.email,
    tenantName: fallback.tenantName || tenant?.fullName || 'Tenant',
    tenantEmail: fallback.tenantEmail || tenant?.email || '', tenantPhone: tenant?.phone || '',
    unitNumber: fallback.unitNumber || tenant?.unitNumber || '', propertyName: fallback.propertyName || tenant?.propertyName || '',
    moveInDate: tenant?.moveInDate || ''
  };
}

/** Receipt for ONE payment (separate PDF) including where the invoice and the whole account stand afterwards. */
export async function buildReceiptPdf(current: Payment, ledgerIn?: TenantLedger): Promise<{ pdf: Buffer; ledger: TenantLedger }> {
  const ledger = ledgerIn || await loadTenantLedger(current.tenantId, current.landlordId, current);
  const invoice = current.invoiceId ? await getStore().get<Invoice>(COLLECTIONS.INVOICES, current.invoiceId) : undefined;
  const row = ledger.summary?.monthlyBreakdown.find((r) => r.invoiceId === current.invoiceId);
  const audit = paymentAuditLines(current);
  const invoiceNumber = invoice?.invoiceNumber || row?.invoiceNumber || current.invoiceId;
  const pdf = await generateReceiptPdf({
    ...partyOf(ledger, current),
    payment: {
      serialNumber: current.serialNumber || generateSerial('RCT'), amount: current.amount, paymentMethod: current.paymentMethod,
      referenceCode: current.referenceCode, paymentDate: current.paymentDate, periodMonth: current.periodMonth || invoice?.periodMonth,
      invoiceNumber,
      audit: audit.length ? { title: current.bankAudit ? 'Verified bank audit trail' : 'Verification note', lines: audit } : undefined
    },
    invoice: invoice || row ? {
      invoiceNumber: String(invoiceNumber || ''), periodMonth: invoice?.periodMonth || row?.periodMonth,
      totalAmount: row?.totalAmount ?? Number(invoice?.totalAmount) ?? 0,
      amountPaid: row?.amountPaid ?? Number(invoice?.amountPaid) ?? 0,
      balance: row ? row.arrearsRemaining : Math.max(0, (Number(invoice?.totalAmount) || 0) - (Number(invoice?.amountPaid) || 0))
    } : undefined,
    position: ledger.position
  });
  return { pdf, ledger };
}

/** Statement of account (separate PDF): every completed payment since move-in plus the updated arrears. */
export async function buildStatementPdf(tenantId: string, landlordId: string | undefined, serialNumber?: string, ledgerIn?: TenantLedger): Promise<{ pdf: Buffer; ledger: TenantLedger }> {
  const ledger = ledgerIn || await loadTenantLedger(tenantId, landlordId);
  const { summary, history } = ledger;
  const last = history[history.length - 1];
  const pdf = await generateStatementPdf({
    ...partyOf(ledger, { tenantName: last?.tenantName, tenantEmail: last?.tenantEmail, unitNumber: last?.unitNumber, propertyName: last?.propertyName }),
    serialNumber: serialNumber || generateSerial('STM'),
    payments: history.map((p) => ({
      paymentDate: p.paymentDate, referenceCode: p.referenceCode || p.serialNumber || '', periodMonth: p.periodMonth || p.notes,
      paymentMethod: p.paymentMethod, amount: p.amount
    })),
    cumulativeTotalPaid: ledger.cumulative,
    position: ledger.position || { arrears: 0, credit: 0, totalInvoiced: 0, totalPaid: ledger.cumulative, asAt: new Date().toISOString() },
    invoices: summary?.monthlyBreakdown
      .slice()
      .sort((a, b) => String(a.dueDate || a.periodMonth).localeCompare(String(b.dueDate || b.periodMonth)))
      .map((r) => ({ invoiceNumber: r.invoiceNumber, periodMonth: r.periodMonth, totalAmount: r.totalAmount, amountPaid: r.amountPaid, balance: r.arrearsRemaining, status: r.status }))
  });
  return { pdf, ledger };
}

/**
 * Sends the payment e-mail for a posted payment. It carries: the updated arrears in the body, the receipt as one PDF and
 * the statement of every payment since move-in as a SEPARATE PDF. Never throws.
 */
export async function sendReceipt(payment: Payment, invoice?: Invoice): Promise<void> {
  try {
    const store = getStore();
    const tenant = payment.tenantId ? await store.get<Tenant>(COLLECTIONS.TENANTS, payment.tenantId) : undefined;
    const to = payment.tenantEmail || tenant?.email;
    if (!to) return;
    const serial = payment.serialNumber || generateSerial('RCT');
    const name = payment.tenantName || tenant?.fullName || 'Resident';
    const stmtSerial = generateSerial('STM');
    const paid: Payment = { ...payment, serialNumber: serial };

    // One fresh look at the account (the payment is already saved), shared by both PDFs and the e-mail text.
    const ledger = await loadTenantLedger(payment.tenantId, payment.landlordId, paid).catch((e) => { console.warn('[receipt] ledger failed:', (e as any)?.message); return null; });
    const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
    const receiptFile = `Receipt_${serial}.pdf`;
    const statementFile = `Statement_${stmtSerial}.pdf`;
    let haveReceipt = false;
    let haveStatement = false;
    if (ledger) {
      try { attachments.push({ filename: receiptFile, content: (await buildReceiptPdf(paid, ledger)).pdf, contentType: 'application/pdf' }); haveReceipt = true; }
      catch (e) { console.warn('[receipt] receipt PDF failed:', (e as any)?.message); }
      if (payment.tenantId) {
        try { attachments.push({ filename: statementFile, content: (await buildStatementPdf(payment.tenantId, payment.landlordId, stmtSerial, ledger)).pdf, contentType: 'application/pdf' }); haveStatement = true; }
        catch (e) { console.warn('[receipt] statement PDF failed:', (e as any)?.message); }
      }
    }
    const freshInvoice = payment.invoiceId ? await store.get<Invoice>(COLLECTIONS.INVOICES, payment.invoiceId).catch(() => undefined) : undefined;
    const row = ledger?.summary?.monthlyBreakdown.find((r) => r.invoiceId === payment.invoiceId);
    const res = await dispatchSystemEmail({
      recipientEmail: to, recipientName: name, landlordId: payment.landlordId, documentId: payment.id,
      subject: `Payment receipt ${payment.referenceCode} (KSh ${Number(payment.amount).toLocaleString('en-KE')})${ledger?.position ? (ledger.position.arrears > 0 ? ` - balance KSh ${ledger.position.arrears.toLocaleString('en-KE')}` : ' - account up to date') : ''}`,
      emailType: 'Payment Receipt', prefix: 'RCT', serialNumber: serial,
      bodyHtml: receiptEmailHtml({
        pay: payment, invoice: freshInvoice || invoice, serial, recipientName: name, history: ledger?.history || [payment],
        cumulative: ledger?.cumulative ?? payment.amount,
        position: ledger?.position, invoiceBalance: row ? row.arrearsRemaining : undefined,
        invoicePaid: row?.amountPaid, invoiceTotal: row?.totalAmount,
        receipt: { filename: receiptFile, attached: haveReceipt, url: `${appBaseUrl()}${signedReceiptPath(payment.id)}` },
        statement: payment.tenantId ? { filename: statementFile, attached: haveStatement, url: `${appBaseUrl()}${signedStatementPath(payment.tenantId, payment.id)}` } : undefined
      }),
      attachments: attachments.length ? attachments : undefined,
      // If the first attempt fails for a temporary reason the server retries; this keeps the payment's status truthful.
      onRetryResult: async (delivered) => { await store.update(COLLECTIONS.PAYMENTS, payment.id, { externalDeliveryStatus: delivered ? 'delivered' : 'failed' }).catch(() => undefined); }
    });
    await store.update(COLLECTIONS.PAYMENTS, payment.id, { externalDeliveryStatus: res.deliveryStatus }).catch(() => undefined);
  } catch (err) {
    console.warn('[receipt] dispatch failed:', (err as any)?.message || err);
  }
}
