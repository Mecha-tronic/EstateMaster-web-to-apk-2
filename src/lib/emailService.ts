import crypto from 'crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Transporter } from 'nodemailer';
import { EmailLog } from '../types.js';

// nodemailer is loaded lazily so the module graph (and the unit tests) do not need it unless SMTP is configured.
// Resolved from the process working directory so it works in both ESM (tsx) and the CJS production bundle.
const nodeRequire = createRequire(path.join(process.cwd(), 'package.json'));
const loadNodemailer = (): typeof import('nodemailer') => nodeRequire('nodemailer');

// Cache transporter instance using lazy initialization
let transporterInstance: Transporter | null = null;
let lastSmtpCheckConfig: string = '';

/**
 * Generates an official unique serial number for communications and records.
 * e.g., SN-INV-2026-94812, SN-RCT-2026-38291, SN-OTP-2026-10492
 */
export function generateUniqueSerialNumber(prefix: 'INV' | 'RCT' | 'OTP' | 'SEC' | 'QTE' | 'WLC' | 'MNT' | 'SUB' = 'SEC'): string {
  // CSPRNG: serials must not be guessable or sequential.
  return `SN-${prefix}-${new Date().getFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/** Escapes text for safe interpolation into HTML. */
function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Single-line header-safe text (prevents header / display-name injection). */
function headerSafe(value: unknown, max = 200): string {
  return String(value ?? '').replace(/[\r\n\u0000-\u001f"<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export type EmailProviderType = 'brevo' | 'resend' | 'gmail' | 'custom_smtp' | 'none';

/** How long any single send may take. A hung connection must fail fast, not hold a request open for minutes. */
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000, dnsTimeout: 8_000 };
const HTTP_SEND_TIMEOUT_MS = 15_000;

/**
 * Resolves e-mail configuration from environment variables.
 *
 * Providers, in the order they are picked:
 *   1. BREVO_API_KEY  + EMAIL_FROM   - sends over HTTPS (port 443). Free (300/day, no card). Works on free hosts.
 *   2. RESEND_API_KEY + EMAIL_FROM   - sends over HTTPS. Needs a verified domain to reach other people.
 *   3. GMAIL_USER + GMAIL_APP_PASSWORD - SMTP.   4. SMTP_HOST/SMTP_USER/SMTP_PASS - SMTP.
 * SMTP needs the host to allow outbound mail ports; Render's free web services block ports 25, 465 and 587.
 */
export function getEmailConfig() {
  const clean = (v?: string) => (v ?? '').trim();
  const brevoApiKey = clean(process.env.BREVO_API_KEY);
  const resendApiKey = clean(process.env.RESEND_API_KEY);
  const gmailUser = clean(process.env.GMAIL_USER);
  const gmailPass = clean(process.env.GMAIL_APP_PASSWORD);
  const smtpHost = clean(process.env.SMTP_HOST);
  const parsedPort = parseInt(clean(process.env.SMTP_PORT), 10);
  const smtpPort = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const smtpSecure = process.env.SMTP_SECURE === 'true' || smtpPort === 465;
  const smtpUser = clean(process.env.SMTP_USER);
  const smtpPass = clean(process.env.SMTP_PASS);
  const explicitFrom = clean(process.env.EMAIL_FROM) || clean(process.env.SMTP_FROM);
  const smtpFrom = explicitFrom || (gmailUser ? `"EstateMaster Kenya" <${gmailUser}>` : `"EstateMaster Kenya" <notifications@estatemaster.co.ke>`);

  let providerType: EmailProviderType = 'none';
  let problem: string | undefined;
  if (brevoApiKey) providerType = 'brevo';
  else if (resendApiKey) providerType = 'resend';
  else if (gmailUser && gmailPass) providerType = 'gmail';
  else if (smtpHost && smtpUser && smtpPass) providerType = 'custom_smtp';

  // An API provider rejects every message from a sender it has not verified, so a missing sender is a setup error.
  if ((providerType === 'brevo' || providerType === 'resend') && !parseFrom(explicitFrom)) {
    problem = 'EMAIL_FROM is missing or not an email address. Set it to the sender you verified, for example: EstateMaster <you@example.com>';
    providerType = 'none';
  }
  const transport: 'https' | 'smtp' | 'none' = providerType === 'brevo' || providerType === 'resend' ? 'https' : providerType === 'none' ? 'none' : 'smtp';
  // Render sets RENDER=true. Its free web services cannot open SMTP connections at all.
  const hostBlocksSmtp = transport === 'smtp' && Boolean(process.env.RENDER);
  if (hostBlocksSmtp && !problem) {
    problem = "This server runs on Render. Render's free plan blocks the mail ports (25, 465, 587), so Gmail/SMTP cannot send from here. Use BREVO_API_KEY (it sends over the normal web port) or move to a paid Render instance.";
  }

  return {
    isConfigured: providerType !== 'none',
    providerType,
    transport,
    problem,
    hostBlocksSmtp,
    brevoApiKey,
    gmailUser,
    gmailPass,
    resendApiKey,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpPass,
    smtpFrom,
    from: explicitFrom
  };
}

/** Splits `"Name" <a@b.com>` or `a@b.com` into its parts. Returns null if there is no valid address. */
export function parseFrom(raw: string): { name: string; email: string } | null {
  const text = String(raw || '').trim();
  const m = /^\s*"?([^"<]*?)"?\s*<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(text);
  const email = (m ? m[2] : text).trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) return null;
  return { name: headerSafe(m ? m[1] : '', 80) || 'EstateMaster Kenya', email };
}

/** What went wrong with a send, in words a non-technical owner can act on. `transient` = worth trying again later. */
export interface EmailFailure { message: string; hint: string; transient: boolean }

export class EmailSendError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, opts: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'EmailSendError';
    this.status = opts.status;
    this.code = opts.code;
  }
}

export function classifyEmailError(err: any, provider: EmailProviderType = 'none'): EmailFailure {
  const message = String(err?.message || err || 'Unknown error').slice(0, 300);
  const text = message.toLowerCase();
  const status: number | undefined = typeof err?.status === 'number' ? err.status : undefined;
  const code = String(err?.code || '').toUpperCase();
  const smtpCode: number | undefined = typeof err?.responseCode === 'number' ? err.responseCode : undefined;
  const onRender = Boolean(process.env.RENDER);

  if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ENOTFOUND', 'EDNS', 'ENETWORK'].includes(code) || /timed? ?out|timeout/.test(text)) {
    const isSmtp = provider === 'gmail' || provider === 'custom_smtp';
    return {
      message, transient: true,
      hint: isSmtp && onRender
        ? "The server could not reach the mail server. Render's free plan blocks the mail ports (25, 465, 587). Use BREVO_API_KEY instead, which sends over the normal web port."
        : isSmtp ? 'The server could not reach the mail server. Check SMTP_HOST and SMTP_PORT, and that the host allows outgoing mail.'
        : 'The server could not reach the email service in time. This is usually temporary.'
    };
  }
  if (code === 'EAUTH' || smtpCode === 535 || smtpCode === 534) {
    return { message, transient: false, hint: 'The mail login was refused. Check the username and password (Gmail needs an App Password, not your normal password).' };
  }
  if (status === 401 || status === 403) {
    if (/not (yet )?activated|activate (it|your)|account.*(suspended|blocked|disabled|pending)/.test(text)) {
      return { message, transient: false, hint: 'The email service has not activated your account yet. New Brevo accounts are checked before they can send: open the Brevo dashboard, finish any verification it asks for (or contact Brevo support), then try again.' };
    }
    if (/\bip\b/.test(text)) return { message, transient: false, hint: "Brevo blocked this server's IP address. In Brevo open Settings > Security > Authorized IPs, find the API keys row and click Deactivate for API (a free Render server's address changes)." };
    return { message, transient: false, hint: `The ${provider === 'resend' ? 'RESEND_API_KEY' : 'BREVO_API_KEY'} was refused. Check that it is copied in full and has not been deleted.` };
  }
  if ((status === 400 || status === 403 || status === 429) && /daily|quota|limit (reached|exceeded)|reached your .*limit/.test(text)) {
    return { message, transient: false, hint: "The email service's daily sending limit has been reached (Brevo free allows 300 e-mails a day). Sending works again tomorrow." };
  }
  if (status === 400 && /sender|from/.test(text)) {
    return { message, transient: false, hint: 'The sender address in EMAIL_FROM is not verified with the email service. Verify it there (Brevo: Settings > Senders, Domains, IPs > Senders), then try again.' };
  }
  if (status === 429 || (status !== undefined && status >= 500) || (smtpCode !== undefined && smtpCode >= 400 && smtpCode < 500)) {
    return { message, transient: true, hint: 'The email service is busy or temporarily unavailable. The server will try again.' };
  }
  if (smtpCode !== undefined || status !== undefined) {
    return { message, transient: false, hint: 'The email service refused this message (for example the recipient address does not exist).' };
  }
  return { message, transient: false, hint: 'The message could not be sent.' };
}

/**
 * Lazily initializes and returns the nodemailer transporter (SMTP providers only).
 */
export function getTransporter(): Transporter | null {
  const config = getEmailConfig();
  if (config.transport !== 'smtp') return null;
  const configSignature = JSON.stringify({
    provider: config.providerType,
    host: config.smtpHost,
    port: config.smtpPort,
    user: config.smtpUser || config.gmailUser,
    secure: config.smtpSecure
  });

  if (transporterInstance && lastSmtpCheckConfig === configSignature) {
    return transporterInstance;
  }

  try {
    if (config.providerType === 'gmail') {
      transporterInstance = loadNodemailer().createTransport({
        service: 'gmail',
        ...SMTP_TIMEOUTS,
        auth: { user: config.gmailUser, pass: config.gmailPass }
      });
    } else {
      transporterInstance = loadNodemailer().createTransport({
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpSecure,
        ...SMTP_TIMEOUTS,
        auth: { user: config.smtpUser, pass: config.smtpPass },
        // Certificates are checked. Only a self-signed internal mail server needs SMTP_ALLOW_SELF_SIGNED=true.
        ...(process.env.SMTP_ALLOW_SELF_SIGNED === 'true' ? { tls: { rejectUnauthorized: false } } : {})
      });
    }
    lastSmtpCheckConfig = configSignature;
    return transporterInstance;
  } catch (err) {
    console.error('[EmailService] Error creating nodemailer transporter:', err);
    return null;
  }
}

type Attachment = { filename: string; content?: any; path?: string; contentType?: string; encoding?: string };

function attachmentBase64(a: Attachment): string | null {
  const c = a.content;
  if (Buffer.isBuffer(c)) return c.toString('base64');
  if (c instanceof Uint8Array) return Buffer.from(c).toString('base64');
  if (typeof c === 'string') return Buffer.from(c, a.encoding === 'base64' ? 'base64' : 'utf8').toString('base64');
  return null;
}

async function postJson(url: string, headers: Record<string, string>, payload: unknown): Promise<any> {
  const limitMs = Number(process.env.EMAIL_HTTP_TIMEOUT_MS) > 0 ? Number(process.env.EMAIL_HTTP_TIMEOUT_MS) : HTTP_SEND_TIMEOUT_MS;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), limitMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: JSON.stringify(payload), signal: ctl.signal });
    const text = await res.text().catch(() => '');
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const reason = data?.message || data?.error?.message || data?.error || data?.name || text.slice(0, 200) || `HTTP ${res.status}`;
      throw new EmailSendError(String(reason), { status: res.status });
    }
    return data;
  } catch (err: any) {
    if (err instanceof EmailSendError) throw err;
    if (err?.name === 'AbortError') throw new EmailSendError(`The email service did not answer within ${Math.round(limitMs / 1000) || 1} seconds`, { code: 'ETIMEDOUT' });
    throw new EmailSendError(String(err?.message || 'network error'), { code: String(err?.cause?.code || 'ENETWORK') });
  } finally {
    clearTimeout(timer);
  }
}

/** Sends one message over an HTTPS e-mail API (Brevo or Resend). Returns the provider's message id. */
async function sendViaHttpsApi(config: ReturnType<typeof getEmailConfig>, m: {
  to: { name: string; address: string }; subject: string; html: string; serial: string; attachments?: Attachment[];
}): Promise<string | undefined> {
  const sender = parseFrom(config.from)!;
  const files = (m.attachments || []).map((a) => ({ name: a.filename, b64: attachmentBase64(a), type: a.contentType })).filter((a) => a.b64);
  if (config.providerType === 'brevo') {
    const data = await postJson('https://api.brevo.com/v3/smtp/email', { 'api-key': config.brevoApiKey }, {
      sender: { name: sender.name, email: sender.email },
      to: [{ email: m.to.address, name: m.to.name || undefined }],
      subject: m.subject,
      htmlContent: m.html,
      ...(files.length ? { attachment: files.map((f) => ({ name: f.name, content: f.b64 })) } : {}),
      headers: { 'X-EstateMaster-Serial-Number': m.serial }
    });
    return data?.messageId;
  }
  const data = await postJson('https://api.resend.com/emails', { Authorization: `Bearer ${config.resendApiKey}` }, {
    from: `${sender.name} <${sender.email}>`,
    to: [m.to.address],
    subject: m.subject,
    html: m.html,
    ...(files.length ? { attachments: files.map((f) => ({ filename: f.name, content: f.b64 })) } : {}),
    headers: { 'X-EstateMaster-Serial-Number': m.serial }
  });
  return data?.id;
}

/**
 * Wraps HTML content in a branded, modern, mobile-responsive EstateMaster email template
 * with an official verified serial number banner and security footer.
 */
export function wrapInEstateMasterTemplate(
  recipientName: string,
  serialNumber: string,
  heading: string,
  contentHtml: string,
  badgeText: string = 'OFFICIAL COMMUNICATION'
): string {
  const currentDate = new Date().toLocaleDateString('en-KE', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(heading)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #0f172a;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f1f5f9; padding: 24px 12px;">
    <tr>
      <td align="center">
        <!-- Main Card Container -->
        <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 600px; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px -2px rgba(15, 23, 42, 0.08); border: 1px solid #e2e8f0;">
          
          <!-- Brand Header -->
          <tr>
            <td style="background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 28px 24px; text-align: left; border-bottom: 3px solid #0284c7;">
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="font-size: 22px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px; display: inline-block;">
                      <span style="color: #38bdf8;">Estate</span>Master
                    </div>
                    <div style="font-size: 11px; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 1.5px; margin-top: 3px;">
                      Kenya Commercial & Residential Property Systems
                    </div>
                  </td>
                  <td align="right" valign="top">
                    <div style="display: inline-block; background-color: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3); color: #38bdf8; font-size: 10px; font-weight: 700; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.8px;">
                      ${esc(badgeText)}
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Serial Number Verification Watermark Banner -->
          <tr>
            <td style="background-color: #f8fafc; border-bottom: 1px solid #e2e8f0; padding: 12px 24px;">
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <span style="font-size: 11px; color: #64748b; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Document Serial No:</span>
                    <span style="font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 13px; font-weight: 700; color: #0284c7; background-color: #e0f2fe; padding: 2px 8px; border-radius: 6px; margin-left: 6px; border: 1px solid #bae6fd;">
                      ${esc(serialNumber)}
                    </span>
                  </td>
                  <td align="right">
                    <span style="font-size: 11px; color: #64748b;">${currentDate}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Content Body -->
          <tr>
            <td style="padding: 32px 28px; color: #334155; font-size: 14px; line-height: 1.6;">
              <div style="margin-bottom: 18px;">
                <p style="margin: 0; font-size: 15px; color: #0f172a; font-weight: 600;">
                  Dear ${esc(recipientName || 'Valued Member')},
                </p>
              </div>

              ${contentHtml}
            </td>
          </tr>

          <!-- Security & Audit Footer -->
          <tr>
            <td style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 24px; text-align: center;">
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="font-size: 12px; color: #64748b; line-height: 1.5; text-align: center;">
                    <p style="margin: 0 0 6px 0; font-weight: 600; color: #334155;">
                      🛡️ EstateMaster Kenya Real Estate Management Platform
                    </p>
                    <p style="margin: 0 0 10px 0; font-size: 11px; color: #94a3b8;">
                      Nairobi, Kenya • Automated Notification Dispatch Service • Support: support@estatemaster.co.ke
                    </p>
                    <div style="display: inline-block; padding: 6px 12px; background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 10px; color: #475569; font-family: monospace;">
                      AUTHENTICATED SERIAL CODE: ${esc(serialNumber)}
                    </div>
                    <p style="margin: 12px 0 0 0; font-size: 10px; color: #94a3b8;">
                      This personalized message was generated and dispatched automatically to your registered account email. If you received this in error, please disregard or report it to security@estatemaster.co.ke.
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}

/**
 * Sends one e-mail with a unique serial number, with a single attempt and a hard time limit.
 * - configured and accepted by the provider -> externalDelivered: true
 * - configured but refused / unreachable    -> status 'failed' with a plain-language `errorHint` (and `transient`)
 * - not configured                          -> status 'not_configured'; the message only exists in the in-app inbox
 * Retrying is the caller's job (see mailer.ts), because only the caller knows if the message is still worth sending.
 */
export async function sendPersonalizedEmail(options: {
  recipientEmail: string;
  recipientName: string;
  subject: string;
  bodyHtml: string;
  emailType: EmailLog['emailType'];
  serialNumber?: string;
  documentId?: string;
  attachments?: Attachment[];
}): Promise<{
  success: boolean;
  serialNumber: string;
  externalDelivered: boolean;
  status: 'delivered' | 'failed' | 'not_configured';
  messageId?: string;
  error?: string;
  errorHint?: string;
  transient?: boolean;
  providerType: string;
}> {
  const serialNumber = options.serialNumber || generateUniqueSerialNumber(
    options.emailType === 'Invoice' ? 'INV' :
    options.emailType === 'Payment Receipt' ? 'RCT' :
    options.emailType === 'Security OTP' ? 'OTP' :
    options.emailType === 'Security Alert' ? 'SEC' :
    options.emailType === 'Quote' ? 'QTE' :
    options.emailType === 'Welcome & Lease' ? 'WLC' : 'MNT'
  );

  const config = getEmailConfig();

  // If body is not already a complete HTML document, wrap in official branded template
  const completeHtml = options.bodyHtml.includes('<html')
    ? options.bodyHtml
    : wrapInEstateMasterTemplate(
        options.recipientName,
        serialNumber,
        options.subject,
        options.bodyHtml,
        options.emailType.toUpperCase()
      );

  if (!config.isConfigured) {
    console.log(`[EmailService] No email provider configured. Message ${serialNumber} for ${options.recipientEmail} is kept in the app inbox only.${config.problem ? ` Setup problem: ${config.problem}` : ''}`);
    return {
      success: true,
      serialNumber,
      externalDelivered: false,
      status: 'not_configured',
      error: config.problem || 'Email delivery is not set up on this server (the message is kept in the app inbox only).',
      errorHint: config.problem,
      providerType: 'stored_in_app'
    };
  }

  const to = { name: headerSafe(options.recipientName, 120), address: headerSafe(options.recipientEmail, 254).replace(/\s/g, '') };
  const subject = `${headerSafe(options.subject, 240)} [${headerSafe(serialNumber, 40)}]`;
  const started = Date.now();
  try {
    console.log(`[EmailService] Sending ${options.emailType} to ${to.address} via ${config.providerType}...`);
    let messageId: string | undefined;
    if (config.transport === 'https') {
      messageId = await sendViaHttpsApi(config, { to, subject, html: completeHtml, serial: serialNumber, attachments: options.attachments });
    } else {
      const transporter = getTransporter();
      if (!transporter) throw new EmailSendError('The mail transport could not be created', { code: 'ECONFIG' });
      const info = await transporter.sendMail({
        from: config.smtpFrom,
        to,
        subject,
        html: completeHtml,
        attachments: options.attachments,
        headers: {
          'X-EstateMaster-Serial-Number': serialNumber,
          'X-EstateMaster-Type': options.emailType,
          'X-Priority': options.emailType === 'Security OTP' || options.emailType === 'Security Alert' ? '1' : '3'
        }
      });
      messageId = info.messageId;
    }
    console.log(`[EmailService] Delivered to ${to.address} in ${Date.now() - started} ms (id ${messageId || 'n/a'}).`);
    return { success: true, serialNumber, externalDelivered: true, status: 'delivered', messageId, providerType: config.providerType };
  } catch (sendErr: any) {
    const failure = classifyEmailError(sendErr, config.providerType);
    console.error(`[EmailService] Delivery to ${to.address} failed after ${Date.now() - started} ms: ${failure.message}`);
    return {
      success: true,
      serialNumber,
      externalDelivered: false,
      status: 'failed',
      error: failure.message,
      errorHint: failure.hint,
      transient: failure.transient,
      providerType: config.providerType
    };
  }
}
