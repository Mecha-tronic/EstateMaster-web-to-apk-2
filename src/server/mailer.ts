/**
 * Outbound email (server-side only).
 *
 *  - Every message is stored in the `emails` log (scoped by landlordId / recipient so users can only
 *    read their own).
 *  - There is NO public "send arbitrary email" endpoint any more; callers are server code or
 *    authorised routes that build the message from trusted templates.
 *  - OTP e-mails are never written to the readable log (the code would otherwise be visible to anyone
 *    who can read the log).
 */
import { sendPersonalizedEmail, generateUniqueSerialNumber } from '../lib/emailService.js';
import { saveEmailToDb, updateEmailInDb } from './db.js';
import { newId, escapeHtml } from '../lib/security.js';
import type { EmailLog } from '../types.js';

export interface DispatchOptions {
  recipientEmail: string;
  recipientName: string;
  subject: string;
  bodyHtml: string;
  emailType: EmailLog['emailType'];
  prefix?: 'INV' | 'RCT' | 'OTP' | 'SEC' | 'QTE' | 'WLC' | 'MNT' | 'SUB';
  documentId?: string;
  serialNumber?: string;
  landlordId?: string;
  attachments?: Array<{ filename: string; content?: any; path?: string; contentType?: string; encoding?: string }>;
  /** When true the body is NOT stored in the log (OTPs, secrets). Sensitive messages are never retried in the background. */
  sensitive?: boolean;
  /** Set false to send once only. By default a message that fails for a temporary reason is retried in the background. */
  retry?: boolean;
  /** Called once if a background retry finally delivers (true) or gives up (false). */
  onRetryResult?: (delivered: boolean) => void | Promise<void>;
}

export interface DispatchResult {
  success: boolean;
  serialNumber: string;
  externalDelivered: boolean;
  /** 'pending' = could not be sent yet, the server is trying again in the background. */
  deliveryStatus: NonNullable<EmailLog['externalDeliveryStatus']>;
  emailLog: EmailLog;
}

/** Waits (ms) before each background retry. After the last one the message is marked failed. Override with EMAIL_RETRY_DELAYS_MS="30000,180000". */
function retryDelays(): number[] {
  const raw = process.env.EMAIL_RETRY_DELAYS_MS;
  if (raw !== undefined) return raw.split(',').map((x) => parseInt(x.trim(), 10)).filter((n) => Number.isFinite(n) && n >= 0);
  return [30_000, 180_000];
}

async function patchLog(id: string, patch: Partial<EmailLog>): Promise<void> {
  try { await updateEmailInDb(id, patch); } catch (err) { console.warn('[mailer] could not update email log:', (err as any)?.message); }
}

/** One background retry; schedules the next one if it fails again for a temporary reason. Timers never keep the process alive. */
function scheduleRetry(options: DispatchOptions, serial: string, logId: string, attemptsDone: number): void {
  const delays = retryDelays();
  if (attemptsDone > delays.length) return;
  const timer = setTimeout(async () => {
    let r;
    try {
      r = await sendPersonalizedEmail({
        recipientEmail: options.recipientEmail, recipientName: options.recipientName, subject: options.subject, bodyHtml: options.bodyHtml,
        emailType: options.emailType, serialNumber: serial, documentId: options.documentId, attachments: options.attachments
      });
    } catch (err: any) {
      r = { externalDelivered: false, transient: false, error: String(err?.message || err), errorHint: undefined, messageId: undefined } as any;
    }
    const attempts = attemptsDone + 1;
    if (r.externalDelivered) {
      await patchLog(logId, { externalDeliveryStatus: 'delivered', deliveryMessageId: r.messageId || '', deliveryError: '', deliveryHint: '', deliveryAttempts: attempts });
      try { await options.onRetryResult?.(true); } catch { /* the callback must not break delivery bookkeeping */ }
    } else if (r.transient && attempts <= delays.length) {
      await patchLog(logId, { deliveryError: String(r.error || '').slice(0, 200), deliveryHint: String(r.errorHint || '').slice(0, 300), deliveryAttempts: attempts });
      scheduleRetry(options, serial, logId, attempts);
    } else {
      await patchLog(logId, { externalDeliveryStatus: 'failed', deliveryError: String(r.error || '').slice(0, 200), deliveryHint: String(r.errorHint || '').slice(0, 300), deliveryAttempts: attempts });
      try { await options.onRetryResult?.(false); } catch { /* ignore */ }
    }
  }, delays[attemptsDone - 1]);
  (timer as any).unref?.();
}

export async function dispatchSystemEmail(options: DispatchOptions): Promise<DispatchResult> {
  const serial = options.serialNumber || generateUniqueSerialNumber(options.prefix || 'SEC');
  const delivery = await sendPersonalizedEmail({
    recipientEmail: options.recipientEmail,
    recipientName: options.recipientName,
    subject: options.subject,
    bodyHtml: options.bodyHtml,
    emailType: options.emailType,
    serialNumber: serial,
    documentId: options.documentId,
    attachments: options.attachments
  });

  const willRetry = delivery.status === 'failed' && Boolean(delivery.transient) && options.retry !== false && !options.sensitive && retryDelays().length > 0;
  const deliveryStatus: DispatchResult['deliveryStatus'] =
    delivery.externalDelivered ? 'delivered' : delivery.status === 'not_configured' ? 'simulated_fallback' : willRetry ? 'pending' : 'failed';

  const emailLog: EmailLog = {
    id: newId('email'),
    landlordId: options.landlordId,
    serialNumber: serial,
    recipientEmail: options.recipientEmail.toLowerCase(),
    recipientName: options.recipientName,
    subject: options.subject,
    bodyHtml: options.sensitive ? '<p>Security message (content withheld from the in-app log).</p>' : options.bodyHtml,
    emailType: options.emailType,
    sentAt: new Date().toISOString(),
    readStatus: false,
    documentId: options.documentId,
    externalDeliveryStatus: deliveryStatus,
    deliveryMessageId: delivery.messageId,
    deliveryError: delivery.error ? String(delivery.error).slice(0, 200) : undefined,
    deliveryHint: delivery.errorHint ? String(delivery.errorHint).slice(0, 300) : undefined,
    deliveryAttempts: delivery.status === 'not_configured' ? 0 : 1
  };
  try {
    await saveEmailToDb(emailLog);
  } catch (err) {
    console.warn('[mailer] could not persist email log:', (err as any)?.message);
  }
  if (willRetry) scheduleRetry(options, serial, emailLog.id, 1);
  return { success: true, serialNumber: serial, externalDelivered: delivery.externalDelivered, deliveryStatus, emailLog };
}

/** OTP email. In development with no SMTP the code is printed to the server console ONLY (never returned to the client). */
export async function sendOtpEmail(opts: {
  to: string; name: string; otp: string; purpose: string; minutes?: number; landlordId?: string;
}): Promise<boolean> {
  const serial = generateUniqueSerialNumber('OTP');
  const mins = opts.minutes ?? 5;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px">
      <p>Your EstateMaster verification code for <strong>${escapeHtml(opts.purpose)}</strong> is:</p>
      <p style="font-size:30px;letter-spacing:6px;font-weight:700;font-family:monospace">${escapeHtml(opts.otp)}</p>
      <p style="color:#475569;font-size:13px">It expires in ${mins} minutes and can be used once. EstateMaster staff will never ask you for this code.
      If you did not request it, change your password immediately.</p>
    </div>`;
  const r = await dispatchSystemEmail({
    recipientEmail: opts.to,
    recipientName: opts.name,
    subject: `Your EstateMaster verification code`,
    bodyHtml: html,
    emailType: 'Security OTP',
    serialNumber: serial,
    prefix: 'OTP',
    landlordId: opts.landlordId,
    sensitive: true
  });
  if (!r.externalDelivered && process.env.NODE_ENV !== 'production') {
    console.log(`[dev-otp] ${opts.purpose} code for ${opts.to}: ${opts.otp}  (SMTP not configured; shown only in server console)`);
  }
  return r.externalDelivered;
}
