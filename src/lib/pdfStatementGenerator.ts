import { createRequire } from 'node:module';
import path from 'node:path';

// Invoice PDF. (Receipt and statement PDFs live in pdfReceiptStatement.ts.)
// pdfkit is loaded lazily (only when a PDF is actually generated).
// Resolved from the process working directory so it works in both ESM (tsx) and the CJS production bundle.
const nodeRequire = createRequire(path.join(process.cwd(), 'package.json'));
const loadPdfKit = (): any => nodeRequire('pdfkit');

export interface InvoicePdfOptions {
  companyName?: string;
  landlordName?: string;
  landlordPhone?: string;
  landlordEmail?: string;
  landlordPaybill?: string;
  landlordTill?: string;
  bankName?: string;
  accountName?: string;
  accountNumber?: string;
  invoice: {
    id?: string;
    serialNumber?: string;
    invoiceNumber: string;
    issueDate?: string;
    dueDate?: string;
    periodMonth?: string;
    rentAmount?: number;
    waterFee?: number;
    trashFee?: number;
    maintenanceFee?: number;
    discount?: number;
    previousArrears?: number;
    totalAmount: number;
    status?: string;
    notes?: string;
    unitNumber?: string;
    propertyName?: string;
  };
  tenantName: string;
  tenantEmail?: string;
  tenantPhone?: string;
  unitNumber?: string;
  propertyName?: string;
  propertyAddress?: string;
}

/**
 * Formats Kenyan Shillings with commas
 */
function formatMoney(amount: number): string {
  return `KSh ${Number(amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

/**
 * Generates an official, publication-quality PDF Monthly Rent Invoice
 * with complete itemized breakdown, arrears calculation, and registered payment channels.
 */
export function generateInvoicePdf(options: InvoicePdfOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new (loadPdfKit())({
        size: 'A4',
        margin: 40,
        info: {
          Title: `Monthly Invoice - #${options.invoice.invoiceNumber}`,
          Author: options.companyName || options.landlordName || 'EstateMaster Kenya',
          Subject: `Rental Invoice for ${options.tenantName}`,
          Keywords: 'Invoice, Rent, EstateMaster, Kenya',
        },
      });

      const buffers: Buffer[] = [];
      doc.on('data', (chunk) => buffers.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', (err) => reject(err));

      const primaryColor = '#0F172A'; // Deep Navy
      const accentColor = '#0284C7';  // Cyan / Sky
      const textMuted = '#64748B';
      const textDark = '#1E293B';
      const borderLine = '#E2E8F0';

      // -------------------------------------------------------------
      // 1. BRAND HEADER & DOCUMENT TITLE
      // -------------------------------------------------------------
      doc.rect(40, 40, 515, 6).fill(accentColor);

      const headerTop = 55;

      // Brand Logo / Title
      doc
        .font('Helvetica-Bold')
        .fontSize(20)
        .fillColor(primaryColor)
        .text('Estate', 40, headerTop, { continued: true })
        .fillColor(accentColor)
        .text('Master')
        .fontSize(9)
        .font('Helvetica-Bold')
        .fillColor(textMuted)
        .text(
          (options.companyName || options.landlordName || 'KENYA PROPERTY MANAGEMENT & RENT SYSTEMS').toUpperCase(),
          40,
          headerTop + 24
        );

      const docSerial = options.invoice.serialNumber || `SN-INV-${Date.now().toString().slice(-6)}`;
      doc
        .font('Helvetica-Bold')
        .fontSize(14)
        .fillColor(primaryColor)
        .text('OFFICIAL RENTAL INVOICE', 250, headerTop, { align: 'right', width: 305 });

      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor(accentColor)
        .text(`INVOICE #${options.invoice.invoiceNumber}`, 250, headerTop + 18, { align: 'right', width: 305 });

      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor(textMuted)
        .text(`SERIAL: ${docSerial}`, 250, headerTop + 32, { align: 'right', width: 305 });

      // Horizontal Divider
      doc
        .strokeColor(borderLine)
        .lineWidth(1)
        .moveTo(40, 98)
        .lineTo(555, 98)
        .stroke();

      // -------------------------------------------------------------
      // 2. INVOICE METADATA & RECIPIENT DETAILS
      // -------------------------------------------------------------
      const metaY = 108;

      // Left Box: Landlord & Premises
      doc.rect(40, metaY, 250, 82).fillAndStroke('#F8FAFC', borderLine);
      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(accentColor)
        .text('ISSUER & PROPERTY PREMISES', 50, metaY + 8);

      doc
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .fillColor(textDark)
        .text(options.companyName || options.landlordName || 'Estate Management', 50, metaY + 22);

      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(textMuted)
        .text(`Building: ${options.propertyName || options.invoice.propertyName || 'Property Premises'}`, 50, metaY + 36)
        .text(`Address: ${options.propertyAddress || 'Nairobi, Kenya'}`, 50, metaY + 48)
        .text(`Contact: ${options.landlordEmail || 'support@estatemaster.co.ke'} • ${options.landlordPhone || '+254 700 000 000'}`, 50, metaY + 60);

      // Right Box: Tenant & Billing Period
      doc.rect(305, metaY, 250, 82).fillAndStroke('#F8FAFC', borderLine);
      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(accentColor)
        .text('BILLED TENANT & TIMELINES', 315, metaY + 8);

      doc
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .fillColor(textDark)
        .text(`${options.tenantName} (Unit ${options.unitNumber || options.invoice.unitNumber || 'A1'})`, 315, metaY + 22);

      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(textMuted)
        .text(`Email: ${options.tenantEmail || 'N/A'} • Phone: ${options.tenantPhone || 'N/A'}`, 315, metaY + 36)
        .text(`Billing Period: ${options.invoice.periodMonth || 'Current Month'}`, 315, metaY + 48)
        .text(`Issue Date: ${options.invoice.issueDate || new Date().toISOString().split('T')[0]} • Due Date: ${options.invoice.dueDate}`, 315, metaY + 60);

      // -------------------------------------------------------------
      // 3. ITEMIZED BREAKDOWN TABLE
      // -------------------------------------------------------------
      const tableTop = 202;

      // Table Header Row
      doc.rect(40, tableTop, 515, 22).fill('#1E293B');
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor('#FFFFFF')
        .text('ITEM DESCRIPTION', 50, tableTop + 6)
        .text('CATEGORY', 330, tableTop + 6)
        .text('AMOUNT (KSH)', 440, tableTop + 6, { align: 'right', width: 105 });

      let currentY = tableTop + 22;

      // Line items array
      const items: Array<{ label: string; cat: string; amount: number; isArrears?: boolean; isDiscount?: boolean }> = [
        { label: `Base Monthly Rent (${options.invoice.periodMonth || 'Current Month'})`, cat: 'Rent', amount: options.invoice.rentAmount || 0 },
      ];

      if (options.invoice.previousArrears && options.invoice.previousArrears > 0) {
        items.push({ label: 'Outstanding Previous Arrears (Unpaid Balance)', cat: 'Overdue Arrears', amount: options.invoice.previousArrears, isArrears: true });
      }
      if (options.invoice.waterFee && options.invoice.waterFee > 0) {
        items.push({ label: 'Water & Utility Charges', cat: 'Utilities', amount: options.invoice.waterFee });
      }
      if (options.invoice.trashFee && options.invoice.trashFee > 0) {
        items.push({ label: 'Trash Collection & Sanitation', cat: 'Service', amount: options.invoice.trashFee });
      }
      if (options.invoice.maintenanceFee && options.invoice.maintenanceFee > 0) {
        items.push({ label: 'Maintenance & Repairs Charge', cat: 'Maintenance', amount: options.invoice.maintenanceFee });
      }
      if (options.invoice.discount && options.invoice.discount > 0) {
        items.push({ label: 'Special Promotional Discount', cat: 'Credit / Discount', amount: options.invoice.discount, isDiscount: true });
      }

      items.forEach((item, idx) => {
        const rowHeight = 22;
        const isEven = idx % 2 === 0;
        const rowBg = item.isArrears ? '#FEF3C7' : (isEven ? '#FFFFFF' : '#F8FAFC');

        doc.rect(40, currentY, 515, rowHeight).fillAndStroke(rowBg, borderLine);

        doc
          .font(item.isArrears ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(8.5)
          .fillColor(item.isArrears ? '#92400E' : (item.isDiscount ? '#15803D' : textDark))
          .text(item.label, 50, currentY + 6);

        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor(item.isArrears ? '#B45309' : textMuted)
          .text(item.cat, 330, currentY + 6);

        const amtStr = item.isDiscount ? `-${formatMoney(item.amount)}` : formatMoney(item.amount);
        doc
          .font('Helvetica-Bold')
          .fontSize(8.5)
          .fillColor(item.isArrears ? '#92400E' : (item.isDiscount ? '#15803D' : textDark))
          .text(amtStr, 440, currentY + 6, { align: 'right', width: 105 });

        currentY += rowHeight;
      });

      // Total Due Highlight Bar
      currentY += 4;
      doc.rect(40, currentY, 515, 30).fill('#0F172A');

      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor('#FFFFFF')
        .text('TOTAL AMOUNT PAYABLE', 50, currentY + 9);

      doc
        .font('Helvetica-Bold')
        .fontSize(13)
        .fillColor('#38BDF8')
        .text(formatMoney(options.invoice.totalAmount), 350, currentY + 8, { align: 'right', width: 195 });

      currentY += 40;

      // -------------------------------------------------------------
      // 4. REGISTERED PAYMENT CHANNELS
      // -------------------------------------------------------------
      doc.rect(40, currentY, 515, 80).fillAndStroke('#F0FDF4', '#86EFAC');

      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .fillColor('#166534')
        .text('OFFICIAL REGISTERED PAYMENT CHANNELS', 50, currentY + 8);

      // M-Pesa Column
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor(textDark)
        .text('M-Pesa Mobile Money:', 50, currentY + 24);

      // Only what the landlord actually saved is printed. A sample Paybill here could send a tenant's rent to a stranger.
      const unitForAccount = options.unitNumber || options.invoice.unitNumber;
      doc.font('Helvetica').fontSize(8).fillColor(textMuted);
      if (options.landlordPaybill) {
        doc
          .text(`Paybill Business No: ${options.landlordPaybill}`, 50, currentY + 38)
          .text(`Account No: ${unitForAccount ? `Unit ${unitForAccount}` : ''}`, 50, currentY + 50);
      }
      if (options.landlordTill) {
        doc.text(`Buy Goods Till No: ${options.landlordTill}`, 50, currentY + (options.landlordPaybill ? 62 : 38));
      }
      if (!options.landlordPaybill && !options.landlordTill) {
        doc.text('Not provided. Please ask your landlord.', 50, currentY + 38);
      }

      // Bank Column
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor(textDark)
        .text('Bank Wire Transfer:', 305, currentY + 24);

      doc.font('Helvetica').fontSize(8).fillColor(textMuted);
      if (options.accountNumber) {
        doc
          .text(`Bank: ${options.bankName || ''}`, 305, currentY + 38)
          .text(`A/C Name: ${options.accountName || options.companyName || options.landlordName || ''}`, 305, currentY + 50)
          .text(`A/C No: ${options.accountNumber}`, 305, currentY + 62);
      } else {
        doc.text('Not provided. Please ask your landlord.', 305, currentY + 38);
      }

      currentY += 92;

      // -------------------------------------------------------------
      // 5. OFFICIAL AUTHENTICATION FOOTER
      // -------------------------------------------------------------
      const footerY = Math.max(currentY, 730);
      doc
        .strokeColor(borderLine)
        .lineWidth(1)
        .moveTo(40, footerY)
        .lineTo(555, footerY)
        .stroke();

      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(textDark)
        .text('ESTATEMASTER KENYA OFFICIAL INVOICE STATEMENT', 40, footerY + 8, { align: 'center', width: 515 });

      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(textMuted)
        .text(
          `Document Serial: ${docSerial} • Timestamp: ${new Date().toISOString()} • Unit ${options.unitNumber || ''} (${options.propertyName || ''})`,
          40,
          footerY + 18,
          { align: 'center', width: 515 }
        )
        .text(
          'Please ensure prompt payment before the specified due date to avoid automated late fee assessments.',
          40,
          footerY + 28,
          { align: 'center', width: 515 }
        );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
