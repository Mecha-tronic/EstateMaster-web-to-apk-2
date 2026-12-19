export type PropertyType = 'Apartment Building' | 'Apartment Complex' | 'Single Family' | 'Duplex' | 'Condo' | 'Commercial' | 'Residential Apartments' | 'Commercial Office Space';

export interface Landlord {
  id: string;
  name: string;
  companyName: string;
  email: string;
  phone: string;
  password?: string;
  passwordHash?: string;
  passwordSalt?: string;
  passwordAlgo?: string;
  mustChangePassword?: boolean;
  /** Lower-cased email used for uniqueness/lookup (server-maintained). */
  emailLower?: string;
  idNumber?: string;
  // Security & Anti-Hacking Protection
  twoFactorEnabled?: boolean;
  twoFactorSecret?: string;
  failedLoginAttempts?: number;
  lockoutUntil?: string;
  lastLoginAt?: string;
  lastLoginIp?: string;
  securityScore?: number;
  // Subscription Commercialization
  subscriptionStatus?: 'Active' | 'Pending Payment' | 'Expired';
  subscriptionExpiry?: string;
  subscriptionPlan?: string; // e.g. "EstateMaster Annual License (KSH 20,000/yr)"
  subscriptionPaid?: boolean;
  registeredAt?: string;
  createdAt?: string;
  receiptCode?: string;
  // M-Pesa Details
  mpesaPaybill?: string;
  mpesaTillNumber?: string;
  mpesaPhoneNumber?: string;
  /** Server-computed (tenant view): this landlord has connected their own M-Pesa, so a prompt pays into the Paybill/Till shown. */
  mpesaStkEnabled?: boolean;
  // Bank Account Details
  bankName?: string;
  accountName?: string;
  accountNumber?: string;
  branchName?: string;
  swiftCode?: string;
  // Financial Settlement Vault & Tamper Protection
  lastFinancialUpdateAt?: string;
  lastFinancialUpdatedBy?: string;
  financialAuditTrail?: FinancialAuditEntry[];
}

export interface FinancialAuditEntry {
  id: string;
  timestamp: string;
  verifiedMethod: string;
  action: string;
  changedFields?: string[];
  ipAddress?: string;
  summary: string;
}

export interface Property {
  id: string;
  landlordId?: string;
  name: string;
  address?: string;
  location?: string;
  city?: string;
  type?: PropertyType;
  totalUnits?: number;
  occupiedUnits?: number;
  imageUrl?: string;
  description?: string;
  amenities?: string[];
}

export interface Unit {
  id: string;
  landlordId?: string;
  propertyId?: string;
  propertyName?: string;
  unitNumber: string;
  bedrooms?: number;
  bathrooms?: number;
  sqft?: number;
  monthlyRent: number;
  depositAmount?: number;
  status: 'Available' | 'Occupied' | 'Under Maintenance' | 'Vacant';
  type?: string;
  currentTenantName?: string;
  currentTenantEmail?: string;
  features?: string[];
}

export interface Tenant {
  id: string;
  landlordId?: string;
  propertyId?: string;
  unitId?: string;
  propertyName?: string;
  unitNumber?: string;
  fullName: string;
  email: string;
  phone: string;
  password?: string;
  passwordHash?: string;
  passwordSalt?: string;
  passwordAlgo?: string;
  mustChangePassword?: boolean;
  /** Lower-cased email used for uniqueness/lookup (server-maintained). */
  emailLower?: string;
  idNumber?: string;
  // Security & Anti-Hacking Protection
  twoFactorEnabled?: boolean;
  twoFactorSecret?: string;
  failedLoginAttempts?: number;
  lockoutUntil?: string;
  lastLoginAt?: string;
  lastLoginIp?: string;
  securityScore?: number;
  occupation?: string;
  income?: number;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  moveInDate?: string;
  leaseStartDate?: string;
  leaseEndDate?: string;
  monthlyRent?: number;
  depositPaid?: boolean;
  status?: 'Active' | 'Pending Approval' | 'Past';
  profilePictureUrl?: string;
  registeredAt?: string;
}

export interface InvoiceItem {
  description: string;
  amount: number;
}

export interface Invoice {
  id: string;
  invoiceNumber: string;
  /** Short unique reference tenants quote on bank transfers, e.g. "EM-A101-7QK2". */
  paymentReference?: string;
  serialNumber?: string;
  tenantId: string;
  tenantName: string;
  tenantEmail?: string;
  unitId?: string;
  unitNumber?: string;
  propertyName?: string;
  propertyId?: string;
  landlordId?: string;
  issueDate?: string;
  dueDate?: string;
  periodMonth?: string; // e.g. "August 2026"
  rentAmount?: number;
  waterFee?: number;
  trashFee?: number;
  maintenanceFee?: number;
  waterBill?: number;
  electricityBill?: number;
  serviceCharge?: number;
  taxAmount?: number;
  discount?: number;
  previousArrears?: number;
  /** Set when this invoice's unpaid balance was rolled into a later invoice (so it is never collected twice). */
  carriedForwardAmount?: number;
  carriedForwardToInvoiceId?: string;
  totalAmount: number;
  status: 'Unpaid' | 'Paid' | 'Overdue' | 'Partial';
  amountPaid?: number;
  notes?: string;
  emailedToTenant?: boolean;
  emailSentAt?: string;
  externalDeliveryStatus?: 'delivered' | 'simulated_fallback' | 'failed' | 'pending';
}

export interface Quote {
  id: string;
  landlordId?: string;
  tenantId?: string;
  quoteNumber: string;
  serialNumber?: string;
  tenantName?: string;
  applicantName?: string;
  tenantEmail?: string;
  tenantPhone?: string;
  unitId?: string;
  unitNumber?: string;
  propertyName?: string;
  monthlyRentQuote?: number;
  monthlyRent?: number;
  depositQuote?: number;
  securityDeposit?: number;
  waterDeposit?: number;
  electricityDeposit?: number;
  leasePreparationFee?: number;
  leaseTermMonths?: number;
  issueDate?: string;
  validUntil?: string;
  estimatedUtilities?: number;
  specialDiscount?: number;
  totalMoveInCost: number;
  notes?: string;
  status: 'Sent' | 'Accepted' | 'Expired' | 'Active' | 'Pending';
  createdAt?: string;
  emailedToTenant?: boolean;
  emailSentAt?: string;
  applicantEmail?: string;
  externalDeliveryStatus?: 'delivered' | 'simulated_fallback' | 'failed' | 'pending';
}

export interface Payment {
  id: string;
  invoiceId?: string;
  serialNumber?: string;
  tenantId?: string;
  tenantName: string;
  tenantEmail?: string;
  unitNumber?: string;
  propertyName?: string;
  propertyId?: string;
  landlordId?: string;
  periodMonth?: string;
  amount: number;
  paymentMethod: 'M-Pesa' | 'Bank Transfer' | 'Credit Card' | 'Cash' | 'Check';
  referenceCode: string;
  paymentDate: string;
  status: 'Completed' | 'Pending Verification' | 'Failed';
  notes?: string;
  externalDeliveryStatus?: 'delivered' | 'simulated_fallback' | 'failed' | 'pending';
  /** Where the money was confirmed: a verified bank/M-Pesa feed, or manual landlord entry. */
  verificationSource?: PaymentVerificationSource;
  /** Bank that settled the transaction (when paid by bank rails). */
  bank?: SupportedBank | 'mpesa';
  /** Id of the immutable bank_transactions ledger row backing this payment. */
  bankTransactionId?: string;
  /** Tamper-evident audit trail shown on receipts for bank-verified payments. */
  bankAudit?: BankAuditTrail;
  /** Who recorded it when entered manually (landlord id). */
  recordedBy?: string;
}

export type PaymentVerificationSource =
  | 'bank-webhook'
  | 'bank-api-query'
  | 'mpesa-daraja'
  | 'statement-reconciliation'
  | 'manual-landlord'
  | 'test-mode'
  | 'mpesa-sandbox';

export type SupportedBank = 'equity' | 'kcb' | 'coop' | 'pesalink';

export interface BankAuditTrail {
  bank: SupportedBank | 'mpesa';
  bankReference: string;
  channel?: string;
  verifiedVia: PaymentVerificationSource;
  signatureVerified?: boolean;
  receivedAt: string;
  verifiedAt: string;
  matchMethod?: 'invoice-reference' | 'unit-number' | 'phone-number' | 'manual-assignment' | 'api-query';
  matchConfidence?: number;
  payerName?: string;
  payerPhoneMasked?: string;
  accountMasked?: string;
  currency?: string;
}

export interface MaintenanceRequest {
  id: string;
  landlordId?: string;
  tenantId?: string;
  tenantName: string;
  tenantEmail?: string;
  unitId?: string;
  unitNumber?: string;
  propertyName?: string;
  propertyId?: string;
  title?: string;
  description: string;
  category?: 'Plumbing' | 'Electrical' | 'HVAC' | 'Appliance' | 'Structural' | 'Locks & Keys' | 'Other';
  urgency?: 'Emergency' | 'High' | 'Medium' | 'Low';
  status: 'Open' | 'In Progress' | 'Completed' | 'Cancelled' | 'Pending';
  submittedAt?: string;
  createdAt?: string;
  resolvedAt?: string;
  aiTriageSummary?: string;
  aiSuggestedDiy?: string;
  aiEstimatedCost?: string;
  cost?: number;
  isBilled?: boolean;
  billedToInvoiceId?: string;
  billedAt?: string;
  billedAmount?: number;
  photoUrl?: string;
  assignedTechnician?: string;
}

export interface EmailLog {
  id: string;
  /** Owning landlord (used to scope who can read the message log). */
  landlordId?: string;
  serialNumber?: string;
  recipientEmail: string;
  recipientName: string;
  subject: string;
  bodyHtml: string;
  emailType: 'Invoice' | 'Quote' | 'Welcome & Lease' | 'Payment Receipt' | 'Maintenance Update' | 'Security OTP' | 'Security Alert' | 'System Diagnostics';
  sentAt: string;
  readStatus: boolean;
  documentId?: string; // invoice or quote id
  externalDeliveryStatus?: 'delivered' | 'failed' | 'simulated_fallback' | 'pending';
  deliveryMessageId?: string;
  deliveryError?: string;
  /** Plain-language reason and fix when delivery failed (shown to the landlord). */
  deliveryHint?: string;
  /** How many times the server has tried to send this message. */
  deliveryAttempts?: number;
}

export interface AiQuoteRequest {
  tenantName: string;
  tenantEmail: string;
  unitId: string;
  leaseTermMonths: number;
  moveInDate: string;
  specialRequests?: string;
}

export interface AiInvoiceRequest {
  tenantId: string;
  periodMonth: string;
  customCharges?: { description: string; amount: number }[];
  notes?: string;
}

export interface AiTriageRequest {
  title: string;
  description: string;
  category: string;
  unitNumber: string;
}

export type SecurityEventType = 
  | 'LOGIN_SUCCESS'
  | 'FAILED_LOGIN'
  | 'ACCOUNT_LOCKED'
  | 'PASSWORD_CHANGED'
  | '2FA_ENABLED'
  | '2FA_DISABLED'
  | 'SENSITIVE_DATA_MODIFIED'
  | 'BANK_DETAILS_MODIFIED'
  | 'UNAUTHORIZED_PAYMENT_DETAILS_CHANGE_ATTEMPT'
  | 'SESSION_REVOKED'
  | 'SUSPICIOUS_ACTIVITY'
  | 'STEP_UP_VERIFIED'
  | 'ACCESS_DENIED'
  | 'ACCOUNT_REGISTERED'
  | 'PAYMENT_RECORDED'
  | 'PAYMENT_REVERSED'
  | 'PASSWORD_RESET_REQUIRED';

export interface SecurityLog {
  id: string;
  userId?: string;
  userEmail: string;
  role: 'landlord' | 'tenant' | 'system';
  eventType: SecurityEventType;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  description: string;
  ipAddress: string;
  userAgent?: string;
  timestamp: string;
}

export interface UserSession {
  sessionId: string;
  id?: string;
  userId: string;
  userEmail: string;
  role: 'landlord' | 'tenant';
  ipAddress: string;
  device: string;
  deviceType?: 'mobile' | 'desktop';
  browser: string;
  createdAt: string;
  lastActive: string;
  isCurrent?: boolean;
}

export interface SecurityStatus {
  twoFactorEnabled: boolean;
  failedLoginAttempts: number;
  isLocked: boolean;
  lockoutRemainingSeconds: number;
  securityScore: number;
  recentLogs: SecurityLog[];
  activeSessions: UserSession[];
}

export interface UnaccountedPayment {
  id: string;
  landlordId?: string;
  bankTransactionId?: string;
  bank?: SupportedBank | 'mpesa';
  currency?: string;
  source: 'M-Pesa Till' | 'M-Pesa Paybill' | 'Bank Transfer' | 'Pesalink' | 'EFT / Wire' | 'Direct Deposit';
  referenceCode: string;
  senderName?: string;
  senderPhone?: string;
  amount: number;
  receivedDate: string;
  rawNarration?: string;
  accountReferenceRaw?: string;
  bankName?: string;
  notes?: string;
  status: 'Pending Assignment' | 'Reconciled' | 'Ignored';
  ignoredReason?: string;
  reconciledTenantId?: string;
  reconciledTenantName?: string;
  reconciledInvoiceId?: string;
  reconciledAt?: string;
  suggestedTenantId?: string;
  suggestedTenantName?: string;
  suggestedUnitNumber?: string;
  matchConfidence?: number; // 0 - 100
}

export interface BankStatementRecord {
  id: string;
  date: string;
  referenceCode: string;
  description: string;
  amount: number;
  bankName: string;
  matchedTenantId?: string;
  matchedTenantName?: string;
  matchedUnitNumber?: string;
  matchedInvoiceId?: string;
  matchConfidence?: number;
  matchReason?: string;
  isReconciled?: boolean;
  /** Set when the row cannot be submitted (e.g. no bank reference). */
  parseWarning?: string;
  /** Outcome returned by the server after a reconcile run. */
  serverOutcome?: 'posted' | 'queued' | 'duplicate' | 'rejected' | 'ignored';
  serverReason?: string;
}


