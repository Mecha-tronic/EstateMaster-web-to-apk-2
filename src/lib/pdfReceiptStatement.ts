/**
 * Two separate, official PDFs for a tenant:
 *   1. generateReceiptPdf()   - one payment: what was paid, how it was verified, and where the account stands afterwards.
 *   2. generateStatementPdf() - every completed payment since move-in, the running total and the updated arrears.
 * They are e-mailed together after each payment but are independent files, so either can be downloaded on its own.
 *
 * pdfkit is loaded lazily from the process working directory so this works in both ESM (tsx) and the CJS production bundle.
 * Every coordinate is absolute and no text is placed below y = 760, so pdfkit never adds a stray blank page.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

const nodeRequire = createRequire(path.join(process.cwd(), 'package.json'));
const loadPdfKit = (): any => nodeRequire('pdfkit');

const NAVY = '#0F172A';
const ACCENT = '#0284C7';
const GREEN = '#16A34A';
const RED = '#B91C1C';
const MUTED = '#64748B';
const DARK = '#1E293B';
const BORDER = '#E2E8F0';
const PAGE_BOTTOM = 760;
const LEFT = 40;
const WIDTH = 515;

export interface PartyInfo {
  companyName?: string;
  landlordName?: string;
  landlordPhone?: string;
  landlordEmail?: string;
  tenantName: string;
  tenantEmail?: string;
  tenantPhone?: string;
  unitNumber?: string;
  propertyName?: string;
  moveInDate?: string;
}

/** Where the whole account stands right now (all invoices, completed payments only). */
export interface AccountPosition {
  /** Total still owed across all invoices. 0 = nothing owed. */
  arrears: number;
  /** Overpayment held as credit. 0 = none. */
  credit: number;
  totalInvoiced: number;
  totalPaid: number;
  /** ISO time the figures were calculated. */
  asAt: string;
}

export interface ReceiptPdfOptions extends PartyInfo {
  payment: {
    serialNumber: string;
    amount: number;
    paymentMethod: string;
    referenceCode: string;
    paymentDate: string;
    periodMonth?: string;
    invoiceNumber?: string;
    audit?: { title: string; lines: string[] };
  };
  /** The invoice this payment went towards, as it stands after the payment. */
  invoice?: { invoiceNumber: string; periodMonth?: string; totalAmount: number; amountPaid: number; balance: number };
  position?: AccountPosition;
}

export interface StatementPaymentLine {
  paymentDate: string;
  referenceCode: string;
  periodMonth?: string;
  paymentMethod: string;
  amount: number;
}
export interface StatementInvoiceLine {
  invoiceNumber: string;
  periodMonth?: string;
  totalAmount: number;
  amountPaid: number;
  balance: number;
  status: string;
}
export interface StatementPdfOptions2 extends PartyInfo {
  serialNumber: string;
  payments: StatementPaymentLine[];
  cumulativeTotalPaid: number;
  position: AccountPosition;
  invoices?: StatementInvoiceLine[];
}

const money = (n: number) => {
  const v = Number(n) || 0;
  const cents = Math.abs(v - Math.round(v)) > 0.004; // whole shillings print without ".00", but 1,234.50 keeps both decimals
  return `KSh ${v.toLocaleString('en-KE', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 })}`;
};
const dateOnly = (iso?: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric' }) : '-';
};
const dateTime = (iso?: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' }) : '-';
};

/** Shortens text with "..." so it never runs into the next column. The font and size must already be set. */
function fit(doc: any, text: string, width: number): string {
  let t = String(text ?? '');
  if (doc.widthOfString(t) <= width) return t;
  while (t.length > 1 && doc.widthOfString(`${t}...`) > width) t = t.slice(0, -1);
  return `${t}...`;
}

function openDoc(info: { Title: string; Author: string; Subject: string }) {
  const doc = new (loadPdfKit())({ size: 'A4', margin: 40, info: { ...info, Keywords: 'EstateMaster, Kenya, Rent' } });
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

function header(doc: any, o: { company?: string; title: string; subtitle: string; serial: string; titleColor: string }) {
  doc.rect(LEFT, 40, WIDTH, 6).fill(ACCENT);
  doc.font('Helvetica-Bold').fontSize(20).fillColor(NAVY).text('Estate', LEFT, 55, { continued: true, lineBreak: false }).fillColor(ACCENT).text('Master');
  doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED)
    .text(fit(doc, (o.company || 'KENYA PROPERTY MANAGEMENT & RENT SYSTEMS').toUpperCase(), 230), LEFT, 79, { width: 230, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(12).fillColor(o.titleColor).text(o.title, 250, 55, { align: 'right', width: 305, lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(o.subtitle, 250, 70, { align: 'right', width: 305, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(10).fillColor(ACCENT).text(`SERIAL: ${o.serial}`, 250, 83, { align: 'right', width: 305, lineBreak: false });
  doc.strokeColor(BORDER).lineWidth(1).moveTo(LEFT, 98).lineTo(555, 98).stroke();
}

/** Tenant + premises card. Returns the y below it. */
function partyCard(doc: any, y: number, p: PartyInfo): number {
  doc.rect(LEFT, y, WIDTH, 68).fillAndStroke('#F8FAFC', BORDER);
  doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text('TENANT', 55, y + 8, { lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(11).fillColor(DARK).text(fit(doc, p.tenantName, 220), 55, y + 20, { width: 220, lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  doc.text(fit(doc, `Email: ${p.tenantEmail || 'N/A'}`, 225), 55, y + 34, { width: 225, lineBreak: false });
  doc.text(fit(doc, `Phone: ${p.tenantPhone || 'N/A'}`, 225), 55, y + 48, { width: 225, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text('PROPERTY', 300, y + 8, { lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(11).fillColor(DARK).text(fit(doc, `Unit ${p.unitNumber || '-'}`, 240), 300, y + 20, { width: 240, lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  doc.text(fit(doc, `Building: ${p.propertyName || '-'}`, 245), 300, y + 34, { width: 245, lineBreak: false });
  doc.text(fit(doc, `Move-in date: ${p.moveInDate ? dateOnly(p.moveInDate) : 'Active tenancy'}`, 245), 300, y + 48, { width: 245, lineBreak: false });
  return y + 68 + 12;
}

/** Starts a new page when `needed` points do not fit. Returns the y to continue at. */
function room(doc: any, y: number, needed: number): number {
  if (y + needed <= PAGE_BOTTOM) return y;
  doc.addPage();
  return 40;
}

function footer(doc: any, y: number, serial: string, p: PartyInfo, kind: string) {
  const top = room(doc, y + 14, 44);
  doc.strokeColor(BORDER).lineWidth(1).moveTo(LEFT, top).lineTo(555, top).stroke();
  doc.font('Helvetica-Bold').fontSize(8).fillColor(DARK)
    .text(`ESTATEMASTER ${kind} - ELECTRONICALLY GENERATED RECORD`, LEFT, top + 8, { align: 'center', width: WIDTH, lineBreak: false });
  doc.font('Helvetica').fontSize(7.5).fillColor(MUTED)
    .text(fit(doc, `Unit ${p.unitNumber || '-'} (${p.propertyName || '-'}) - Serial ${serial}`, WIDTH), LEFT, top + 19, { align: 'center', width: WIDTH, lineBreak: false })
    .text(fit(doc, `Issued by ${p.companyName || p.landlordName || 'the landlord'}${p.landlordPhone ? ` - ${p.landlordPhone}` : ''}${p.landlordEmail ? ` - ${p.landlordEmail}` : ''}`, WIDTH), LEFT, top + 29, { align: 'center', width: WIDTH, lineBreak: false });
}

interface Col { title: string; x: number; w: number; align?: 'left' | 'right'; bold?: boolean; color?: string }

/** Draws a striped table that continues on new pages (repeating its header). Returns the y below the last row. */
function table(doc: any, startY: number, cols: Col[], rows: string[][], emptyText: string): number {
  const head = (y: number) => {
    doc.rect(LEFT, y, WIDTH, 20).fill(NAVY);
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF');
    cols.forEach((c) => doc.text(c.title, c.x, y + 6, { width: c.w, align: c.align || 'left', lineBreak: false }));
    return y + 20;
  };
  let y = room(doc, startY, 20 + 22);
  y = head(y);
  if (!rows.length) {
    doc.rect(LEFT, y, WIDTH, 24).fillAndStroke('#FFFFFF', BORDER);
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(emptyText, 50, y + 8, { width: 495, lineBreak: false });
    return y + 24;
  }
  rows.forEach((r, i) => {
    if (y + 20 > PAGE_BOTTOM) { doc.addPage(); y = head(40); }
    doc.rect(LEFT, y, WIDTH, 20).fillAndStroke(i % 2 ? '#F8FAFC' : '#FFFFFF', BORDER);
    cols.forEach((c, k) => {
      doc.font(c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(c.color || DARK);
      doc.text(fit(doc, r[k] ?? '', c.w), c.x, y + 6, { width: c.w, align: c.align || 'left', lineBreak: false });
    });
    y += 20;
  });
  return y;
}

/** The "where do I stand" figure shown on both documents. Returns the y below it. */
function arrearsBox(doc: any, y: number, pos: AccountPosition, label: string): number {
  const owing = pos.arrears > 0;
  const credit = !owing && pos.credit > 0;
  const fill = owing ? '#FEF2F2' : '#F0FDF4';
  const stroke = owing ? '#FCA5A5' : '#86EFAC';
  const ink = owing ? RED : '#166534';
  doc.rect(LEFT, y, WIDTH, 48).fillAndStroke(fill, stroke);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(ink).text(label, 55, y + 9, { width: 280, lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor(ink)
    .text(owing ? 'Amount still owed across all invoices' : credit ? 'Overpayment held as credit on your account' : 'Nothing is owed - account is up to date', 55, y + 25, { width: 280, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(18).fillColor(ink)
    .text(owing ? money(pos.arrears) : credit ? `Credit ${money(pos.credit)}` : 'NIL', 300, y + 14, { align: 'right', width: 240, lineBreak: false });
  return y + 48 + 12;
}

// ===========================================================================
// 1. RECEIPT
// ===========================================================================
export function generateReceiptPdf(o: ReceiptPdfOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const { doc, done } = openDoc({
        Title: `Payment Receipt - ${o.payment.serialNumber}`,
        Author: o.companyName || 'EstateMaster Kenya',
        Subject: `Payment receipt for ${o.tenantName}`
      });
      done.then(resolve, reject);

      header(doc, { company: o.companyName, title: 'OFFICIAL PAYMENT RECEIPT', subtitle: 'Proof of payment received', serial: o.payment.serialNumber, titleColor: GREEN });
      let y = partyCard(doc, 108, o);

      // --- this payment ---
      const p = o.payment;
      doc.rect(LEFT, y, WIDTH, 86).fillAndStroke('#F0FDF4', '#86EFAC');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#166534').text('PAYMENT RECEIVED', 55, y + 10, { lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#15803D').text(money(p.amount), 55, y + 26, { width: 230, lineBreak: false });
      doc.font('Helvetica').fontSize(9).fillColor('#166534').text(fit(doc, `Paid on ${dateTime(p.paymentDate)}`, 230), 55, y + 58, { width: 230, lineBreak: false });
      const meta: [string, string][] = [
        ['Reference / code: ', p.referenceCode || 'CONFIRMED'],
        ['Payment method: ', p.paymentMethod || '-'],
        ['Invoice / period: ', [p.invoiceNumber, p.periodMonth].filter(Boolean).join(' - ') || 'Rent'],
        ['Status: ', 'Completed']
      ];
      meta.forEach(([k, v], i) => {
        doc.font('Helvetica').fontSize(9).fillColor('#14532D').text(k, 300, y + 12 + i * 15, { continued: true, lineBreak: false });
        doc.font('Helvetica-Bold').fillColor(i === 3 ? GREEN : '#14532D').text(fit(doc, v, 150), { width: 150, lineBreak: false });
      });
      y += 86 + 12;

      // --- the account after this payment ---
      if (o.position) {
        const inv = o.invoice;
        if (inv) {
          doc.rect(LEFT, y, WIDTH, 78).fillAndStroke('#FFFFFF', BORDER);
          doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text('THE INVOICE THIS PAYMENT WENT TOWARDS', 55, y + 9, { lineBreak: false });
          doc.font('Helvetica-Bold').fontSize(10).fillColor(DARK)
            .text(fit(doc, `Invoice ${inv.invoiceNumber}${inv.periodMonth ? ` - ${inv.periodMonth}` : ''}`, 470), 55, y + 24, { width: 470, lineBreak: false });
          const cells: [string, string, string][] = [
            ['Invoice total', money(inv.totalAmount), DARK],
            ['Paid so far', money(inv.amountPaid), GREEN],
            ['Balance on this invoice', money(inv.balance), inv.balance > 0 ? RED : GREEN]
          ];
          cells.forEach(([k, v, col], i) => {
            const x = 55 + i * 165;
            doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(k, x, y + 46, { width: 155, lineBreak: false });
            doc.font('Helvetica-Bold').fontSize(12).fillColor(col).text(fit(doc, v, 155), x, y + 58, { width: 155, lineBreak: false });
          });
          y += 78 + 12;
        }
        y = arrearsBox(doc, y, o.position, 'UPDATED ARREARS AFTER THIS PAYMENT');
        doc.font('Helvetica').fontSize(8).fillColor(MUTED)
          .text(`Calculated ${dateTime(o.position.asAt)} from every invoice issued to you and every completed payment received. Your full payment history is in the separate Statement of Account PDF.`,
            LEFT, y - 6, { width: WIDTH, lineBreak: true, height: 22 });
        y += 22;
      }

      // --- verification trail ---
      if (p.audit && p.audit.lines.length) {
        const boxH = 28 + p.audit.lines.length * 12;
        y = room(doc, y, boxH + 12);
        doc.rect(LEFT, y, WIDTH, boxH).fillAndStroke('#EFF6FF', '#BFDBFE');
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#1E3A8A').text(p.audit.title.toUpperCase(), 55, y + 8, { lineBreak: false });
        doc.font('Helvetica').fontSize(8).fillColor('#1E40AF');
        p.audit.lines.forEach((ln, i) => doc.text(fit(doc, ln, 485), 55, y + 23 + i * 12, { width: 485, lineBreak: false }));
        y += boxH + 12;
      }

      footer(doc, y, p.serialNumber, o, 'RECEIPT');
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ===========================================================================
// 2. STATEMENT OF ACCOUNT (all payments since move-in)
// ===========================================================================
export function generateStatementPdf(o: StatementPdfOptions2): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const { doc, done } = openDoc({
        Title: `Statement of Account - ${o.serialNumber}`,
        Author: o.companyName || 'EstateMaster Kenya',
        Subject: `Statement of account for ${o.tenantName}`
      });
      done.then(resolve, reject);

      header(doc, { company: o.companyName, title: 'STATEMENT OF ACCOUNT', subtitle: `All payments since move-in - as at ${dateOnly(o.position.asAt)}`, serial: o.serialNumber, titleColor: ACCENT });
      let y = partyCard(doc, 108, o);

      // headline figures
      const cells: [string, string][] = [
        ['TOTAL INVOICED (rent & charges)', money(o.position.totalInvoiced)],
        ['TOTAL PAID SINCE MOVE-IN', money(o.position.totalPaid || o.cumulativeTotalPaid)]
      ];
      doc.rect(LEFT, y, WIDTH, 52).fillAndStroke('#F8FAFC', BORDER);
      cells.forEach(([k, v], i) => {
        const x = 55 + i * 250;
        doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(k, x, y + 10, { width: 235, lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(16).fillColor(i === 1 ? '#15803D' : DARK).text(fit(doc, v, 235), x, y + 24, { width: 235, lineBreak: false });
      });
      y += 52 + 12;
      y = arrearsBox(doc, y, o.position, 'UPDATED ARREARS');

      // all payments
      y = room(doc, y, 60);
      doc.font('Helvetica-Bold').fontSize(12).fillColor(NAVY).text('PAYMENTS RECEIVED SINCE MOVE-IN', LEFT, y, { lineBreak: false });
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text('Every completed payment on this tenancy, oldest first. Reversed or unverified payments are not counted.', LEFT, y + 15, { width: WIDTH, lineBreak: false });
      let running = 0;
      const rows = [...o.payments]
        .sort((a, b) => (new Date(a.paymentDate).getTime() || 0) - (new Date(b.paymentDate).getTime() || 0))
        .map((p, i) => {
          running += Number(p.amount) || 0;
          return [String(i + 1), dateOnly(p.paymentDate), p.referenceCode || '-', p.periodMonth || 'Rent', p.paymentMethod || '-', money(p.amount), money(running)];
        });
      y = table(doc, y + 32, [
        { title: '#', x: 48, w: 18 },
        { title: 'DATE', x: 68, w: 70 },
        { title: 'REFERENCE', x: 140, w: 90, bold: true },
        { title: 'PERIOD', x: 234, w: 80 },
        { title: 'METHOD', x: 318, w: 62 },
        { title: 'AMOUNT', x: 383, w: 78, align: 'right', bold: true, color: ACCENT },
        { title: 'RUNNING TOTAL', x: 465, w: 82, align: 'right' }
      ], rows, 'No completed payments have been recorded yet.');

      // cumulative box
      y = room(doc, y + 10, 46);
      doc.rect(LEFT, y, WIDTH, 42).fillAndStroke('#FEF9C3', '#EAB308');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#854D0E').text('TOTAL PAID SINCE MOVE-IN', 55, y + 9, { lineBreak: false });
      doc.font('Helvetica').fontSize(8.5).fillColor('#713F12').text(`${o.payments.length} completed payment${o.payments.length === 1 ? '' : 's'}`, 55, y + 24, { lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#713F12').text(money(o.cumulativeTotalPaid), 300, y + 13, { align: 'right', width: 240, lineBreak: false });
      y += 42 + 8;

      // per-invoice position
      if (o.invoices && o.invoices.length) {
        y = room(doc, y + 8, 70);
        doc.font('Helvetica-Bold').fontSize(12).fillColor(NAVY).text('INVOICE-BY-INVOICE POSITION', LEFT, y, { lineBreak: false });
        doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text('A balance carried into a later invoice is shown once, on the invoice that collects it.', LEFT, y + 15, { width: WIDTH, lineBreak: false });
        const inv = o.invoices.map((r) => [r.invoiceNumber, r.periodMonth || '-', money(r.totalAmount), money(r.amountPaid), money(r.balance), r.status]);
        y = table(doc, y + 32, [
          { title: 'INVOICE', x: 48, w: 100, bold: true },
          { title: 'PERIOD', x: 152, w: 90 },
          { title: 'INVOICED', x: 245, w: 78, align: 'right' },
          { title: 'PAID', x: 327, w: 78, align: 'right', color: '#15803D' },
          { title: 'BALANCE', x: 409, w: 70, align: 'right', bold: true },
          { title: 'STATUS', x: 487, w: 62 }
        ], inv, 'No invoices yet.');
      }

      footer(doc, y, o.serialNumber, o, 'STATEMENT');
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
