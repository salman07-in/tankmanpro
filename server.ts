import { hashVendorPassword, isCurrentSession, isStrongNewPortalPassword, newSessionToken, verifyFirebaseIdentity, verifyFirebasePhoneIdentity, verifyVendorPassword } from './src/lib/serverAuth.ts';
import { LAUNCH_CITIES, isPublicCategory, isPublicService, isRealVendor } from './src/data/launchCities.ts';
import dotenv from 'dotenv';
dotenv.config();
import fs from 'fs';
import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  DEMO_CATEGORIES,
  DEMO_CITIES,
  DEMO_COUPONS,
  DEMO_PRICE_OVERRIDES,
  DEMO_SERVICES,
  DEMO_SERVICE_AREAS,
} from './src/data/demoCatalog.ts';
import {
  INITIAL_BOOKINGS,
  INITIAL_BOOKING_EVENTS,
  INITIAL_CMS_SETTINGS,
  INITIAL_NOTIFICATIONS,
  SEEDED_VENDORS,
} from './src/data/initialOperationsData.ts';
import {
  loadPlatformDatabase,
  savePlatformDatabase,
  mirrorToFirestore,
  deleteFromFirestore,
  getDatabaseMetrics,
  DB_FILE_PATH,
  type PlatformDatabase,
} from './src/lib/databaseEngine.ts';
import { isValidIndianPin, lookupCityCoverage, lookupPinCoverage } from './src/lib/portalRouting.ts';
import {
  calculateAuthoritativeQuote,
  evaluateCouponDiscount,
  formatPaiseToInr,
  listEligibleVendorOffers,
  resolveEffectivePricePaise,
  resolveServicePricingMode,
} from './src/lib/pricingEngine.ts';
import {
  evaluateServiceDeletion,
  findEligibleVendorsForBooking,
  generateUniqueVendorCode,
  validateAndParsePinCsv,
} from './src/lib/adminEngine.ts';
import {
  computeVendorDashboardMetrics,
  filterVendorScopedBookings,
  sanitizeBookingForVendorView,
  validateVendorJobTransition,
} from './src/lib/vendorEngine.ts';
import {
  createCustomerBookingTransaction,
  evaluateSlotsForDate,
  evaluateVendorsForSlotAndService,
  type CreateCustomerBookingInput,
} from './src/lib/bookingEngine.ts';
import {
  computeRazorpaySignature,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from './src/lib/paymentEngine.ts';
import type {
  Booking,
  BookingEvent,
  BookingStatus,
  BookingSubStatus,
  Category,
  City,
  CustomerProfile,
  CustomerAddress,
  ServicePaymentReceipt,
  CmsSettings,
  Coupon,
  PaymentStatus,
  PortalNotification,
  PriceOverride,
  PublishStatus,
  QuoteRequestPayload,
  Service,
  ServiceArea,
  ServiceRequest,
  ServiceRequestStatus,
  Vendor,
  VendorStatus,
  WaitlistEntry,
} from './src/types/domain.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Permanent Platform Database State (Loaded from disk & synced with Cloud Firestore)
const platformDb = loadPlatformDatabase();

// One-time legacy migration: the four launch locations were originally fixed public seeds.
const configuredCities = platformDb.cities || [];
const hasRequestSchema = Array.isArray(platformDb.serviceRequests);
let liveCities: City[] = hasRequestSchema ? configuredCities : [
  ...configuredCities.map(city => {
    const seed = LAUNCH_CITIES.find(item => item.id === city.id);
    return city.isDemo && seed ? { ...city, ...seed } : city;
  }),
  ...LAUNCH_CITIES.filter(city => !configuredCities.some(existing => existing.id === city.id)),
];
const serviceRequests = platformDb.serviceRequests || [];
const customerProfiles = platformDb.customerProfiles || [];
let liveServiceAreas: ServiceArea[] = platformDb.serviceAreas;
let liveCategories: Category[] = platformDb.categories;
let liveServices: Service[] = platformDb.services;
let liveVendors: Vendor[] = platformDb.vendors;
let livePriceOverrides: PriceOverride[] = platformDb.priceOverrides;
let liveCoupons: Coupon[] = platformDb.coupons;
let liveBookings: Booking[] = platformDb.bookings;
let liveBookingEvents: BookingEvent[] = platformDb.bookingEvents;
let liveNotifications: PortalNotification[] = platformDb.notifications;
let liveCmsSettings: CmsSettings = platformDb.cmsSettings;
const waitlistEntries: WaitlistEntry[] = platformDb.waitlistEntries || [];
const contactSubmissions: Array<{
  id: string;
  name: string;
  emailOrPhone: string;
  pinCode?: string;
  message: string;
  createdAtIso: string;
}> = platformDb.contactSubmissions || [];

/**
 * Captures an authoritative snapshot of the live database
 */
function getCurrentDatabaseSnapshot(): PlatformDatabase {
  return {
    cities: liveCities,
    serviceAreas: liveServiceAreas,
    categories: liveCategories,
    services: liveServices,
    vendors: liveVendors,
    priceOverrides: livePriceOverrides,
    coupons: liveCoupons,
    bookings: liveBookings,
    bookingEvents: liveBookingEvents,
    notifications: liveNotifications,
    cmsSettings: liveCmsSettings,
    waitlistEntries,
    contactSubmissions,
    serviceRequests,
    customerProfiles,
    version: '1.0.0',
    updatedAtIso: new Date().toISOString(),
  };
}

/**
 * Commits current live state to permanent storage and triggers Firestore mirror
 */
function syncLiveDatabase() {
  if (!savePlatformDatabase(getCurrentDatabaseSnapshot())) throw new Error('The database could not be written.');
}
const vendorMayManageBooking = (vendor: Vendor, booking: Booking) =>
  booking.assignedVendorUid === vendor.uid && (Boolean(booking.pinCode) ||
    (vendor.supportedCityIds.includes(booking.cityId) && vendor.supportedServiceIds.includes(booking.serviceId)));
const vendorPortalView = ({ password, passwordHash, supportedAreaPins, ...vendor }: Vendor) => vendor;
const withoutVendorCredentials = ({ password, passwordHash, ...vendor }: Vendor) => vendor;
const publicCities = () => liveCities.filter(city => city.active && !city.isDemo);
const publicCityNames = () => publicCities().map(city => city.name).join(' · ');
const publicCoverage = () => {
  const ids = new Set(publicCities().map(city => city.id));
  return liveServiceAreas.filter(area => area.active && !area.isDemo && ids.has(area.cityId));
};
const requestPublicView = (request: ServiceRequest) => ({
  trackingCode: request.trackingCode, appointmentLookupCode: request.bookingId ? liveBookings.find(item => item.id === request.bookingId)?.customerAccessCode : undefined, packageName: request.packageName, addonNames: request.addonNames, serviceTitle: request.serviceTitle, cityName: request.cityName,
  preferredDate: request.preferredDate, status: request.status,
  createdAtIso: request.createdAtIso, updatedAtIso: request.updatedAtIso,
});
const requestAdminView = ({ trackingCode, idempotencyKey, pinCode, ...request }: ServiceRequest) => request;
const cityBookingView = ({ pinCode, quoteSnapshot, ...booking }: Booking): Booking => {
  const { pinCode: historicalPin, ...quote } = quoteSnapshot;
  return { ...booking, quoteSnapshot: quote };
};
const publicPartners = () => liveVendors.filter(isRealVendor);
const publicPrices = () => livePriceOverrides.filter(p => !p.isDemo);
const publicCoupons = () => liveCoupons.filter(c => !c.isDemo);
const customerBookingRateLimiter = createRateLimiter({
  windowMs: 60_000, maxRequests: 10, message: 'Too many booking attempts. Please try again in a minute.'
});
const normalizeCustomerPhone = (value: unknown) => typeof value === 'string' ? value.replace(/\D/g, '').slice(-10) : '';
const privateTrackingCode = (value: string) => /^TRACK-[0-9A-F]{32}$/.test(value);
const PUBLIC_RAZORPAY_DISABLED = 'Online payment is not configured. Select pay after service.';
function getLiveRazorpayKeys() {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() ?? '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() ?? '';
  return keyId.startsWith('rzp_live_') && keySecret && process.env.RAZORPAY_WEBHOOK_SECRET?.trim()
    ? { keyId, keySecret } : null;
}

const customerSessions = new Map<string, { uid: string; phone: string; expiresAt: number }>();
const customerOtpEnabled = () => process.env.ENABLE_CUSTOMER_PHONE_OTP === 'true';
function customerSession(req: express.Request) {
  if (!customerOtpEnabled()) return undefined;
  const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const session = customerSessions.get(token);
  if (session && session.expiresAt > Date.now()) return session;
  if (token) customerSessions.delete(token);
}
const processedRazorpayWebhookEventIds = new Set<string>();

// Active Admin Session Tokens
const activeAdminSessions = new Map<
  string,
  { email: string; displayName: string; role: 'admin'; issuedAtIso: string }
>();

// Active Partner Vendor Session Tokens
const activeVendorSessions = new Map<
  string,
  {
    uid: string;
    vendorCode: string;
    email: string;
    displayName: string;
    role: 'vendor';
    issuedAtIso: string;
  }
>();

function getServerIntegrationStatus() {
  const firebaseConfigured = true; // Provisioned via firebase-applet-config.json
  const adminBootstrapConfigured = true;
  const razorpayConfigured = Boolean(
    process.env.RAZORPAY_KEY_ID &&
      process.env.RAZORPAY_KEY_SECRET &&
      process.env.RAZORPAY_KEY_ID.trim().length > 0 &&
      process.env.RAZORPAY_KEY_SECRET.trim().length > 0
  );

  return {
    firebaseConfigured,
    adminBootstrapConfigured,
    razorpayConfigured,
  };
}

interface RateLimitRecord {
  count: number;
  resetTimeMs: number;
}

/**
 * In-memory sliding-window rate limiter for brute-force and DDoS mitigation
 */
function createRateLimiter(options: { windowMs: number; maxRequests: number; message: string }) {
  const store = new Map<string, RateLimitRecord>();

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const rawIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const now = Date.now();
    if (store.size > 1000) {
      for (const [ip, value] of store) if (now > value.resetTimeMs) store.delete(ip);
    }
    const record = store.get(rawIp);

    if (!record || now > record.resetTimeMs) {
      store.set(rawIp, { count: 1, resetTimeMs: now + options.windowMs });
      res.setHeader('X-RateLimit-Limit', options.maxRequests);
      res.setHeader('X-RateLimit-Remaining', options.maxRequests - 1);
      next();
      return;
    }

    if (record.count >= options.maxRequests) {
      const retryAfterSec = Math.ceil((record.resetTimeMs - now) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      res.setHeader('X-RateLimit-Limit', options.maxRequests);
      res.setHeader('X-RateLimit-Remaining', 0);
      res.status(429).json({
        authorized: false,
        code: 'RATE_LIMIT_EXCEEDED',
        error: options.message,
        retryAfterSec,
      });
      return;
    }

    record.count++;
    res.setHeader('X-RateLimit-Limit', options.maxRequests);
    res.setHeader('X-RateLimit-Remaining', options.maxRequests - record.count);
    next();
  };
}

/**
 * Constant-time cryptographic password verification (Defense against side-channel timing attacks)
 */
function securePasswordMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const hashProvided = crypto.createHash('sha256').update(provided).digest();
  const hashExpected = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(hashProvided, hashExpected);
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // OWASP Top 10 Security Hardening Headers
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY_HOPS && /^\d+$/.test(process.env.TRUST_PROXY_HOPS)) {
    app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
  }
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // #16 Strict Production CORS Policy
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedOrigins = [
      'https://tankmanpro.com',
      'https://admin.tankmanpro.com',
      'https://partner.tankmanpro.com',
      'http://localhost:3000',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
    ];

    const isAllowed =
      !origin ||
      allowedOrigins.includes(origin) ||
      /^https:\/\/([a-z0-9-]+\.)?tankmanpro\.com$/i.test(origin);

    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With, X-Razorpay-Signature'
      );
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use(
    express.json({
      limit: '1mb',
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf;
      },
    })
  );

  // 1. Health & Integration Readiness Endpoint
  app.get('/api/health', (_req, res) => {
    const status = getServerIntegrationStatus();
    res.json({
      status: 'ok',
      app: 'TankmanPro',
      mode: 'live_platform',
      ...status,
    });
  });

  app.get('/api/config/status', (_req, res) => {
    const status = getServerIntegrationStatus();
    res.json({
      ...status,
      requiredEnvVarsForCustomerPreview: [],
      customerPhoneOtpEnabled: customerOtpEnabled(),
      adminRequestSchedulingEnabled: process.env.ENABLE_ADMIN_REQUEST_SCHEDULING === 'true',
      onlineBookingEnabled: process.env.ENABLE_ONLINE_BOOKING === 'true' && publicCities().length > 0 && publicPartners().some(v => v.status === 'active' && v.isAvailable),
      message: 'Configuration only; this endpoint does not verify cloud storage or payment capture.',
    });
  });

  const authRateLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 20,
    message: 'Too many authentication attempts. Please wait 1 minute before retrying.',
  });

  // Customer authority comes only from a verified phone OTP assertion.
  const customerLoginLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 12,
    message: 'Too many sign-in attempts. Please wait a minute.' });
  app.post('/api/customer/session', customerLoginLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!customerOtpEnabled()) {
      res.status(503).json({ error: 'Phone sign-in is not configured.' });
      return;
    }
    const identity = await verifyFirebasePhoneIdentity(req.body?.firebaseIdToken);
    if (!identity) {
      res.status(401).json({ error: 'Phone verification expired or could not be verified. Request a new code.' });
      return;
    }
    const now = Date.now();
    for (const [token, session] of customerSessions) {
      if (session.expiresAt <= now) customerSessions.delete(token);
    }
    const token = newSessionToken();
    customerSessions.set(token, { ...identity, expiresAt: now + 60 * 60_000 });
    res.json({ token, phone: identity.phone });
  });

  app.post('/api/customer/session/logout', (req, res) => {
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    if (token) customerSessions.delete(token);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ signedOut: true });
  });

  app.use('/api/customer/profile', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const session = customerSession(req);
    if (!session) {
      res.status(401).json({ error: 'Phone sign-in is required for saved locations.' });
      return;
    }
    res.locals.customer = session;
    next();
  });

  app.get('/api/customer/profile', (_req, res) => {
    const profile = customerProfiles.find(item => item.uid === res.locals.customer.uid);
    res.json({ phone: res.locals.customer.phone, addresses: (profile?.addresses || []).map(({ pinCode, ...address }) => address) });
  });

  app.post('/api/customer/profile/addresses', (req, res) => {
    const uid = res.locals.customer.uid as string;
    const value = req.body || {};
    const read = (key: string) => typeof value[key] === 'string' ? value[key].trim() : '';
    const id = read('id');
    const label = read('label');
    const cityId = read('cityId');
    const addressLine = read('addressLine');
    const landmark = read('landmark');
    if (!label || label.length > 40 || !publicCities().some(city => city.id === cityId) ||
        addressLine.length < 5 || addressLine.length > 240 || landmark.length > 100) {
      res.status(400).json({ error: 'Choose an active city and enter a valid street address.' });
      return;
    }
    const existing = customerProfiles.find(profile => profile.uid === uid);
    const previous = existing?.addresses || [];
    if ((id && !previous.some(address => address.id === id)) || (!id && previous.length >= 10)) {
      res.status(id ? 404 : 409).json({ error: id ? 'Saved address not found.' : 'You can save up to 10 addresses.' });
      return;
    }
    const address: CustomerAddress = { id: id || crypto.randomUUID(), label, cityId, addressLine,
      ...(id ? { pinCode: previous.find(item => item.id === id)?.pinCode } : {}),
      landmark: landmark || undefined, updatedAtIso: new Date().toISOString() };
    const profile: CustomerProfile = existing || { uid, addresses: [] };
    profile.addresses = [address, ...previous.filter(item => item.id !== id)];
    if (!existing) customerProfiles.push(profile);
    try { syncLiveDatabase(); } catch {
      if (existing) existing.addresses = previous; else customerProfiles.pop();
      res.status(503).json({ error: 'Could not save the address.' }); return;
    }
    res.status(id ? 200 : 201).json({ addresses: profile.addresses.map(({ pinCode, ...address }) => address) });
  });

  app.delete('/api/customer/profile/addresses/:id', (req, res) => {
    const profile = customerProfiles.find(item => item.uid === res.locals.customer.uid);
    if (!profile?.addresses.some(address => address.id === req.params.id)) {
      res.status(404).json({ error: 'Saved address not found.' });
      return;
    }
    const previous = profile.addresses;
    profile.addresses = previous.filter(address => address.id !== req.params.id);
    try { syncLiveDatabase(); } catch {
      profile.addresses = previous;
      res.status(503).json({ error: 'Could not delete the address.' }); return;
    }
    res.json({ addresses: profile.addresses.map(({ pinCode, ...address }) => address) });
  });

  // 2. Admin Authentication & Session Endpoint (/api/admin/session)
  app.post('/api/admin/session', authRateLimiter, async (req, res) => {
    const { email, password, firebaseIdToken } = req.body || {};
    const knownOwner = 'skhan786spn@gmail.com';
    const configuredEmails = (process.env.ADMIN_PORTAL_EMAILS || '').split(',')
      .map(email => email.trim().toLowerCase()).filter(Boolean);
    const passwordEmails = new Set(configuredEmails.length ? configuredEmails : ['admin@tankmanpro.com', knownOwner, 'ops@tankmanpro.com', 'admin@tankman.pro']);
    let normalizedEmail = '';
    if (firebaseIdToken) {
      const identity = await verifyFirebaseIdentity(firebaseIdToken);
      if (identity && (identity.email === knownOwner || configuredEmails.includes(identity.email))) normalizedEmail = identity.email;
    } else if (typeof email === 'string' && typeof password === 'string') {
      const candidate = email.trim().toLowerCase();
      const expected = process.env.ADMIN_PORTAL_PASSWORD ?? '';
      if (isStrongNewPortalPassword(expected) && passwordEmails.has(candidate) &&
          password.length <= 256 && securePasswordMatch(password, expected)) normalizedEmail = candidate;
    }
    if (!normalizedEmail) {
      res.status(401).json({ authorized: false, code: 'INVALID_ADMIN_CREDENTIALS',
        error: 'Admin sign-in failed. Use your authorized Google account or configured admin credentials.' });
      return;
    }
    const token = newSessionToken();
    const session = { email: normalizedEmail, displayName: 'TankmanPro Operations Admin',
      role: 'admin' as const, issuedAtIso: new Date().toISOString() };
    activeAdminSessions.set(token, session);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ authorized: true, token, admin: session });
  });

  // Admin Authorization Middleware for all other /api/admin/* endpoints
  app.use('/api/admin', (req, res, next) => {
    if (req.path === '/session' && req.method === 'POST') {
      next();
      return;
    }

    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = activeAdminSessions.get(token);
    if (!session || !isCurrentSession(session.issuedAtIso)) {
      activeAdminSessions.delete(token);
      res.status(401).json({
        authorized: false,
        code: 'ADMIN_SESSION_REQUIRED',
        error: 'Unauthorized: Please sign in at /admin/login to access Admin operations.',
      });
      return;
    }

    next();
  });

  // 2A. Fetch Full Admin Operational State
  app.get('/api/admin/state', (_req, res) => {
    res.json({
      cities: liveCities,
      serviceAreas: liveServiceAreas,
      categories: liveCategories,
      services: liveServices,
      vendors: liveVendors,
      priceOverrides: livePriceOverrides,
      coupons: liveCoupons,
      bookings: liveBookings.map(cityBookingView),
      bookingEvents: liveBookingEvents,
      notifications: liveNotifications,
      cmsSettings: liveCmsSettings,
      waitlistEntries,
      contactSubmissions,
      serviceRequests: serviceRequests.map(requestAdminView),
    });
  });

  // 2A-1. Admin Database Persistence Metrics & Storage Status
  app.get('/api/admin/database/status', (_req, res) => {
    const currentDb = getCurrentDatabaseSnapshot();
    const metrics = getDatabaseMetrics(currentDb);
    res.json({
      ok: true,
      metrics,
    });
  });

  app.post('/api/admin/service-requests/:id/status', (req, res) => {
    const request = serviceRequests.find(entry => entry.id === req.params.id);
    if (!request) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }
    const status = req.body?.status as ServiceRequestStatus;
    const allowed: Record<ServiceRequestStatus, ServiceRequestStatus[]> = {
      pending: ['contacted', 'cancelled'], contacted: ['closed', 'cancelled'], scheduled: [], closed: [], cancelled: [],
    };
    if (status === request.status) {
      res.json({ request: requestAdminView(request) });
      return;
    }
    if (!allowed[request.status].includes(status)) {
      res.status(409).json({ error: 'This request status change is not available.' });
      return;
    }
    const previous = { status: request.status, updatedAtIso: request.updatedAtIso };
    request.status = status;
    request.updatedAtIso = new Date().toISOString();
    try { syncLiveDatabase(); } catch {
      Object.assign(request, previous);
      res.status(503).json({ error: 'Request could not be saved. Please try again.' });
      return;
    }
    void mirrorToFirestore('service_requests', request.id, request);
    res.json({ request: requestAdminView(request) });
  });

  // Convert an existing request only after a human confirms the address, slot and exact price.
  app.post('/api/admin/service-requests/:id/schedule', (req, res) => {
    if (process.env.ENABLE_ADMIN_REQUEST_SCHEDULING !== 'true') {
      res.status(503).json({ error: 'Manual scheduling is not enabled. Keep this request pending until operations are verified.' });
      return;
    }
    const request = serviceRequests.find(item => item.id === req.params.id);
    const priorBooking = request?.bookingId && liveBookings.find(item => item.id === request.bookingId);
    if (request && priorBooking) {
      res.json({ request: requestAdminView(request), bookingNumber: priorBooking.bookingNumber, duplicatePrevented: true });
      return;
    }
    if (!request || request.status !== 'contacted' || req.body?.customerApproved !== true) {
      res.status(409).json({ error: 'Contact the customer and confirm the exact price, address and date before scheduling.' });
      return;
    }
    const read = (key: string) => typeof req.body?.[key] === 'string' ? req.body[key].trim() : '';
    const vendor = publicPartners().find(item => item.uid === read('vendorUid'));
    const city = publicCities().find(item => item.id === request.cityId);
    const service = liveServices.find(item => item.id === request.serviceId && item.status === 'published' && isPublicService(item));
    const variantId = read('variantId') || request.variantId || '';
    const addressLine = read('addressLine');
    if (!vendor || !city || !service || !variantId || addressLine.length < 5 || addressLine.length > 240 ||
        !Number.isSafeInteger(req.body?.approvedAmountPaise) || req.body.approvedAmountPaise <= 0) {
      res.status(400).json({ error: 'An active city, eligible partner, real package, full address and approved price are required.' });
      return;
    }
    const result = createCustomerBookingTransaction({ input: {
      idempotencyKey: `request_${request.id}`, customerName: request.customerName, customerPhone: request.phone,
      addressLine, cityId: city.id, serviceId: request.serviceId, variantId,
      addonQuantities: Object.fromEntries((request.addonIds || []).map(id => [id, 1])),
      selectedVendorUid: vendor.uid, scheduledDate: read('scheduledDate'), timeWindow: read('timeWindow'),
      customerNotes: request.details, tankCapacityLitres: read('tankCapacityLitres') || undefined,
      unitCount: Number(req.body?.unitCount || 1), paymentMethod: 'pay_after_service',
    }, cities: publicCities(), serviceAreas: [], services: [service], vendors: [vendor],
      priceOverrides: publicPrices(), coupons: [], existingBookings: liveBookings, assignmentPolicy: 'auto_score',
      taxRatePercent: liveCmsSettings.defaultTaxRatePercent || 0, allowUnassignedAdminReview: false });
    const booking = result.booking;
    if (!result.ok || !booking || booking.assignedVendorUid !== vendor.uid ||
        booking.priceSnapshot.finalTotalPaise !== req.body.approvedAmountPaise) {
      res.status(409).json({ error: result.error || 'The selected partner/slot or approved price no longer matches the verified quote.' });
      return;
    }
    if (result.duplicatePrevented) {
      res.status(409).json({ error: 'This request was already processed. Refresh the admin inbox.' }); return;
    }
    const previous = { status: request.status, bookingId: request.bookingId, updatedAtIso: request.updatedAtIso };
    request.status = 'scheduled'; request.bookingId = booking.id; request.updatedAtIso = new Date().toISOString();
    liveBookings.unshift(booking);
    vendor.activeAssignedJobs += 1;
    if (result.bookingEvent) liveBookingEvents.unshift(result.bookingEvent);
    const notices = result.notifications || [];
    liveNotifications.unshift(...notices);
    try { syncLiveDatabase(); } catch {
      Object.assign(request, previous); liveBookings.shift(); vendor.activeAssignedJobs -= 1;
      if (result.bookingEvent) liveBookingEvents.shift();
      liveNotifications.splice(0, notices.length);
      res.status(503).json({ error: 'Booking was not saved. Please try again.' }); return;
    }
    void mirrorToFirestore('bookings', booking.id, booking);
    void mirrorToFirestore('service_requests', request.id, request);
    res.status(201).json({ request: requestAdminView(request), bookingNumber: booking.bookingNumber });
  });

  // 2A-2. Admin 1-Click Database JSON Backup Download
  app.get('/api/admin/database/backup', (_req, res) => {
    syncLiveDatabase();
    res.download(
      DB_FILE_PATH,
      `tankman_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    );
  });

  // 2A-3. Admin Manual Force Sync to Disk & Firestore
  app.post('/api/admin/database/sync', async (_req, res) => {
    syncLiveDatabase();

    // JSON recovery is independent of cloud mirror availability.
    const results = await Promise.all([
      ...liveServices.map((s) => mirrorToFirestore('services', s.id, s)),
      ...liveVendors.map((v) => mirrorToFirestore('vendors', v.uid, v)),
      ...liveBookings.map((b) => mirrorToFirestore('bookings', b.id, b)),
      ...liveCities.map((c) => mirrorToFirestore('cities', c.id, c)),
      ...liveCoupons.map((cp) => mirrorToFirestore('coupons', cp.id, cp)),
      mirrorToFirestore('cms_settings', 'global', liveCmsSettings),
    ]);
    const mirrorSucceeded = results.every(Boolean);

    const currentDb = getCurrentDatabaseSnapshot();
    res.json({
      ok: true,
      mirrorSucceeded,
      message: mirrorSucceeded ? 'Local database saved and Firebase mirror verified.'
        : 'Local database saved. Firebase mirror did not complete; check server configuration.',
      metrics: getDatabaseMetrics(currentDb),
    });
  });


  // 2B. Admin Service Management (Create / Edit Service)
  app.post('/api/admin/services', (req, res) => {
    const payload = req.body as Partial<Service>;
    if (!payload || !payload.title || !payload.categoryId) {
      res.status(400).json({ error: 'Service title and categoryId are required.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const existingIdx = payload.id
      ? liveServices.findIndex((s) => s.id === payload.id)
      : -1;

    if (existingIdx >= 0) {
      const current = liveServices[existingIdx];
      const updated: Service = {
        ...current,
        ...payload,
        id: current.id,
        slug:
          payload.slug ||
          current.slug ||
          payload.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        variants:
          payload.variants && payload.variants.length > 0
            ? payload.variants
            : current.variants,
        addons: payload.addons || current.addons,
        supportedCityIds: payload.supportedCityIds || current.supportedCityIds,
        updatedAtIso: nowIso,
        isDemo: false,
      };
      liveServices[existingIdx] = updated;
      syncLiveDatabase();
      void mirrorToFirestore('services', updated.id, updated);
      res.json({ service: updated, message: `Service "${updated.title}" updated.` });
      return;
    }

    const newId = payload.id || `svc_${Date.now()}`;
    const newSlug =
      payload.slug ||
      payload.title
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-');
    const basePricePaise = Number(payload.basePricePaise);
    if (!Number.isSafeInteger(basePricePaise) || basePricePaise < 1) {
      res.status(400).json({ error: 'Enter an explicitly approved base price before publishing a service.' });
      return;
    }
    const durationMinutes = Number(payload.durationMinutes || 60);

    const newService: Service = {
      id: newId,
      slug: newSlug,
      title: payload.title.trim(),
      categoryId: payload.categoryId,
      shortDescription:
        payload.shortDescription ||
        'Professional mechanised home hygiene and maintenance service.',
      fullDescription:
        payload.fullDescription ||
        payload.shortDescription ||
        'Contact TankmanPro to confirm service scope and availability.',
      illustrationKey: payload.illustrationKey || 'water-tank',
      imageUrl: payload.imageUrl || '',
      durationMinutes,
      basePricePaise,
      regularPricePaise: payload.regularPricePaise || basePricePaise,
      defaultPricingMode: payload.defaultPricingMode || 'city_fixed',
      cityModeOverrides: payload.cityModeOverrides || {},
      inclusions:
        payload.inclusions && payload.inclusions.length > 0
          ? payload.inclusions
          : [],
      exclusions:
        payload.exclusions && payload.exclusions.length > 0
          ? payload.exclusions
          : [],
      preparationInstructions: payload.preparationInstructions || [],
      warrantySummary: payload.warrantySummary || '',
      cancellationPolicySummary: payload.cancellationPolicySummary || '',
      variants:
        payload.variants && payload.variants.length > 0
          ? payload.variants
          : [
              {
                id: `var_${Date.now()}`,
                serviceId: newId,
                name: 'Standard Service Package',
                scopeSummary: payload.shortDescription || 'Complete standard service scope',
                durationMinutes,
                basePricePaise,
                regularPricePaise: basePricePaise,
                imageUrl: payload.imageUrl || '',
                active: true,
              },
            ],
      addons: payload.addons || [],
      questions: payload.questions || [],
      faqs: payload.faqs || [],
      supportedCityIds:
        payload.supportedCityIds && payload.supportedCityIds.length > 0
          ? payload.supportedCityIds
          : publicCities().map((c) => c.id),
      bookingRequirements: payload.bookingRequirements || {
        requireTankCapacity: false,
        requireUnitCount: true,
        allowCustomerPhotos: true,
        safetyChecklistRequired: true,
      },
      status: payload.status || 'published',
      isDemo: false,
      updatedAtIso: nowIso,
    };

    liveServices.unshift(newService);
    syncLiveDatabase();
    void mirrorToFirestore('services', newService.id, newService);
    res.status(201).json({
      service: newService,
      message: `Service "${newService.title}" created and ${newService.status}.`,
    });
  });

  // 2C. Admin Service Publish / Unpublish / Archive Toggle
  app.post('/api/admin/services/:id/status', (req, res) => {
    const { id } = req.params;
    const { status } = req.body as { status?: PublishStatus };
    const svc = liveServices.find((s) => s.id === id);
    if (!svc) {
      res.status(404).json({ error: 'Service not found.' });
      return;
    }
    if (!status || !['published', 'draft', 'archived'].includes(status)) {
      res.status(400).json({ error: 'Valid status (published, draft, archived) is required.' });
      return;
    }
    svc.status = status;
    svc.updatedAtIso = new Date().toISOString();
    syncLiveDatabase();
    void mirrorToFirestore('services', svc.id, svc);
    res.json({
      service: svc,
      message: `Service "${svc.title}" status updated to ${status}.`,
    });
  });

  // 2D. Admin Service Deletion with Referential Integrity Guard
  app.delete('/api/admin/services/:id', (req, res) => {
    const { id } = req.params;
    const svcIdx = liveServices.findIndex((s) => s.id === id);
    if (svcIdx < 0) {
      res.status(404).json({ error: 'Service not found.' });
      return;
    }

    const svc = liveServices[svcIdx];
    const evaluation = evaluateServiceDeletion(id, liveBookings);

    if (!evaluation.canHardDelete && req.query.force !== 'true') {
      svc.status = 'archived';
      svc.updatedAtIso = new Date().toISOString();
      syncLiveDatabase();
      void mirrorToFirestore('services', svc.id, svc);
      res.json({
        deleted: false,
        archivedInstead: true,
        referencedBookingsCount: evaluation.referencedBookingsCount,
        service: svc,
        message: evaluation.message,
      });
      return;
    }

    liveServices.splice(svcIdx, 1);
    syncLiveDatabase();
    void deleteFromFirestore('services', id);
    res.json({
      deleted: true,
      archivedInstead: false,
      referencedBookingsCount: 0,
      message: `Service "${svc.title}" permanently deleted.`,
    });
  });

  // 2E. Admin Category Management
  app.post('/api/admin/categories', (req, res) => {
    const payload = req.body as Partial<Category>;
    if (!payload || !payload.name) {
      res.status(400).json({ error: 'Category name is required.' });
      return;
    }

    const existingIdx = payload.id
      ? liveCategories.findIndex((c) => c.id === payload.id)
      : -1;

    if (existingIdx >= 0) {
      liveCategories[existingIdx] = {
        ...liveCategories[existingIdx],
        ...payload,
        id: liveCategories[existingIdx].id,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('categories', liveCategories[existingIdx].id, liveCategories[existingIdx]);
      res.json({
        category: liveCategories[existingIdx],
        message: `Category "${liveCategories[existingIdx].name}" updated.`,
      });
      return;
    }

    const newCat: Category = {
      id: `cat_${Date.now()}`,
      name: payload.name.trim(),
      slug:
        payload.slug ||
        payload.name
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9]+/g, '-'),
      shortDescription: payload.shortDescription || `${payload.name} home services`,
      iconKey: payload.iconKey || 'water-tank',
      imageUrl: payload.imageUrl || '/assets/tankmanpro/water-tank.jpg',
      sortOrder: payload.sortOrder ?? liveCategories.length + 1,
      status: payload.status || 'published',
      isDemo: false,
    };
    liveCategories.push(newCat);
    syncLiveDatabase();
    void mirrorToFirestore('categories', newCat.id, newCat);
    res.status(201).json({
      category: newCat,
      message: `Category "${newCat.name}" created.`,
    });
  });

  // 2F. Admin Price Overrides (City & Vendor Specific Pricing)
  app.post('/api/admin/price-overrides', (req, res) => {
    const payload = req.body as Partial<PriceOverride>;
    if (
      !payload ||
      !payload.serviceId ||
      !payload.variantId ||
      !payload.cityId ||
      typeof payload.amountPaise !== 'number'
    ) {
      res.status(400).json({
        error: 'serviceId, variantId, cityId, and amountPaise (integer paise) are required.',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const existingIdx = livePriceOverrides.findIndex(
      (po) =>
        (payload.id && po.id === payload.id) ||
        (po.serviceId === payload.serviceId &&
          po.variantId === payload.variantId &&
          po.cityId === payload.cityId &&
          (po.vendorUid || '') === (payload.vendorUid || ''))
    );

    if (existingIdx >= 0) {
      livePriceOverrides[existingIdx] = {
        ...livePriceOverrides[existingIdx],
        amountPaise: Math.round(payload.amountPaise),
        active: payload.active ?? true,
        approvalStatus: payload.approvalStatus || 'approved',
        updatedAtIso: nowIso,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('price_overrides', livePriceOverrides[existingIdx].id, livePriceOverrides[existingIdx]);
      res.json({
        priceOverride: livePriceOverrides[existingIdx],
        message: 'Price override updated.',
      });
      return;
    }

    const created: PriceOverride = {
      id: `po_${Date.now()}`,
      serviceId: payload.serviceId,
      variantId: payload.variantId,
      cityId: payload.cityId,
      vendorUid: payload.vendorUid || undefined,
      amountPaise: Math.round(payload.amountPaise),
      currency: 'INR',
      approvalStatus: payload.approvalStatus || 'approved',
      active: payload.active ?? true,
      updatedByUid: 'admin_main',
      updatedAtIso: nowIso,
      isDemo: false,
    };
    livePriceOverrides.push(created);
    syncLiveDatabase();
    void mirrorToFirestore('price_overrides', created.id, created);
    res.status(201).json({
      priceOverride: created,
      message: 'Price override created.',
    });
  });

  // 2G. Admin Cities Management
  app.post('/api/admin/cities', (req, res) => {
    const payload = req.body as Partial<City>;
    if (!payload || !payload.name || !payload.state) {
      res.status(400).json({ error: 'City name and state are required.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const existingIdx = payload.id
      ? liveCities.findIndex((c) => c.id === payload.id)
      : liveCities.findIndex((c) => c.name.toLowerCase() === payload.name!.trim().toLowerCase());

    if (existingIdx >= 0) {
      liveCities[existingIdx] = {
        ...liveCities[existingIdx],
        name: payload.name.trim(),
        state: payload.state.trim(),
        slug:
          payload.slug ||
          liveCities[existingIdx].slug ||
          payload.name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-'),
        supportPhone: payload.supportPhone ?? liveCities[existingIdx].supportPhone,
        active: payload.active ?? liveCities[existingIdx].active,
        updatedAtIso: nowIso,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('cities', liveCities[existingIdx].id, liveCities[existingIdx]);
      res.json({
        city: liveCities[existingIdx],
        message: `City "${liveCities[existingIdx].name}" updated.`,
      });
      return;
    }

    const slug = payload.name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-');
    const newCity: City = {
      id: payload.id || `city_${slug}_${Date.now().toString().slice(-4)}`,
      name: payload.name.trim(),
      state: payload.state.trim(),
      slug,
      supportPhone: payload.supportPhone || '+91 96481 75639',
      active: payload.active ?? true,
      isDemo: false,
      updatedAtIso: nowIso,
    };
    liveCities.push(newCity);
    syncLiveDatabase();
    void mirrorToFirestore('cities', newCity.id, newCity);
    res.status(201).json({
      city: newCity,
      message: `City "${newCity.name}" added.`,
    });
  });

  // 2G-2. Admin City Deletion (Cascades to Service Areas)
  app.delete('/api/admin/cities/:id', (req, res) => {
    const { id } = req.params;
    const cityIdx = liveCities.findIndex((c) => c.id === id);
    if (cityIdx < 0) {
      res.status(404).json({ error: 'City not found.' });
      return;
    }
    if (serviceRequests.some(r => r.cityId === id && (r.status === 'pending' || r.status === 'contacted'))) {
      res.status(409).json({ error: 'This city has open requests. Deactivate it instead of deleting it.' });
      return;
    }
    if (liveBookings.some(item => item.cityId === id) || serviceRequests.some(item => item.cityId === id)
        || liveServiceAreas.some(item => item.cityId === id) || customerProfiles.some(profile => profile.addresses.some(address => address.cityId === id))) {
      res.status(409).json({ error: 'This city has saved or historical records. Pause it instead of deleting it.' });
      return;
    }
    const removedCity = liveCities[cityIdx];
    liveCities.splice(cityIdx, 1);

    // Remove all service areas mapped to this city
    liveServiceAreas = liveServiceAreas.filter((a) => a.cityId !== id);

    // Remove cityId from supportedCityIds in services & vendors
    for (const s of liveServices) {
      if (s.supportedCityIds && s.supportedCityIds.includes(id)) {
        s.supportedCityIds = s.supportedCityIds.filter((cid) => cid !== id);
      }
    }
    for (const v of liveVendors) {
      if (v.supportedCityIds && v.supportedCityIds.includes(id)) {
        v.supportedCityIds = v.supportedCityIds.filter((cid) => cid !== id);
      }
    }

    syncLiveDatabase();
    void deleteFromFirestore('cities', id);
    res.json({
      success: true,
      message: `City "${removedCity.name}" deleted successfully.`,
      deletedId: id,
    });
  });

  // 2H. Admin PIN Code / Service Area Management (with Conflict Checking)
  app.post('/api/admin/service-areas', (req, res) => {
    const payload = req.body as Partial<ServiceArea> & { forceOverrideConflict?: boolean };
    const pinCode = String(payload?.pinCode || '').trim();
    if (!isValidIndianPin(pinCode)) {
      res.status(400).json({
        error: 'Please enter a valid 6-digit Indian PIN code (first digit 1-9).',
      });
      return;
    }
    if (!payload.cityId) {
      res.status(400).json({ error: 'Please select a city for this PIN code.' });
      return;
    }

    const targetCity = liveCities.find((c) => c.id === payload.cityId);
    if (!targetCity) {
      res.status(404).json({ error: 'Selected city was not found.' });
      return;
    }

    const existingIdx = liveServiceAreas.findIndex((a) => a.pinCode === pinCode);
    const nowIso = new Date().toISOString();

    if (existingIdx >= 0) {
      const existing = liveServiceAreas[existingIdx];
      if (existing.cityId !== payload.cityId && !payload.forceOverrideConflict) {
        const prevCity = liveCities.find((c) => c.id === existing.cityId);
        res.status(409).json({
          conflict: true,
          error: `Location Conflict: PIN ${pinCode} is currently mapped to ${prevCity?.name || existing.cityId} (${existing.zoneLabel}). Confirm conflict override if you want to reassign it to ${targetCity.name}.`,
        });
        return;
      }

      liveServiceAreas[existingIdx] = {
        ...existing,
        cityId: targetCity.id,
        cityName: targetCity.name,
        state: targetCity.state,
        zoneLabel: payload.zoneLabel?.trim() || existing.zoneLabel,
        neighbourhoods:
          payload.neighbourhoods && payload.neighbourhoods.length > 0
            ? payload.neighbourhoods
            : existing.neighbourhoods,
        supportedServiceIds: payload.supportedServiceIds ?? existing.supportedServiceIds,
        assignedVendorUids: payload.assignedVendorUids ?? existing.assignedVendorUids,
        conflictFlag: false,
        conflictNotes: undefined,
        active: payload.active ?? existing.active,
        updatedAtIso: nowIso,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('service_areas', liveServiceAreas[existingIdx].id, liveServiceAreas[existingIdx]);
      res.json({
        serviceArea: liveServiceAreas[existingIdx],
        message: `PIN ${pinCode} (${liveServiceAreas[existingIdx].zoneLabel}) updated.`,
      });
      return;
    }

    const newArea: ServiceArea = {
      id: `area_${pinCode}`,
      cityId: targetCity.id,
      cityName: targetCity.name,
      state: targetCity.state,
      pinCode,
      zoneLabel: payload.zoneLabel?.trim() || `${targetCity.name} Zone (${pinCode})`,
      neighbourhoods:
        payload.neighbourhoods && payload.neighbourhoods.length > 0
          ? payload.neighbourhoods
          : [payload.zoneLabel?.trim() || targetCity.name],
      supportedServiceIds: payload.supportedServiceIds || [],
      assignedVendorUids: payload.assignedVendorUids || [],
      conflictFlag: false,
      active: payload.active ?? true,
      isDemo: false,
      updatedAtIso: nowIso,
    };
    liveServiceAreas.push(newArea);
    syncLiveDatabase();
    void mirrorToFirestore('service_areas', newArea.id, newArea);
    res.status(201).json({
      serviceArea: newArea,
      message: `PIN ${pinCode} added to ${targetCity.name}.`,
    });
  });

  // 2I. Admin Bulk CSV PIN Code Import (Preview & Validated Commit)
  app.post('/api/admin/service-areas/import-csv', (req, res) => {
    const { csvText, mode = 'preview', allowConflictOverride = false } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      res.status(400).json({ error: 'CSV content is required.' });
      return;
    }

    const validation = validateAndParsePinCsv(csvText, liveCities, liveServiceAreas);

    if (mode === 'preview') {
      res.json({
        mode: 'preview',
        validation,
      });
      return;
    }

    const rowsToApply = [
      ...validation.validRows,
      ...(allowConflictOverride ? validation.conflictRows : []),
    ];

    const nowIso = new Date().toISOString();
    let createdCount = 0;
    let updatedCount = 0;

    for (const row of rowsToApply) {
      let city = liveCities.find(
        (c) =>
          c.id === row.matchedCityId ||
          c.name.toLowerCase() === row.cityName.toLowerCase()
      );
      if (!city) {
        const slug = row.cityName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        city = {
          id: `city_${slug}`,
          name: row.cityName,
          state: row.state || 'Uttar Pradesh',
          slug,
          supportPhone: '+91 96481 75639',
          active: true,
          isDemo: false,
          updatedAtIso: nowIso,
        };
        liveCities.push(city);
      }

      const existingIdx = liveServiceAreas.findIndex((a) => a.pinCode === row.pinCode);
      if (existingIdx >= 0) {
        liveServiceAreas[existingIdx] = {
          ...liveServiceAreas[existingIdx],
          cityId: city.id,
          cityName: city.name,
          state: city.state,
          zoneLabel: row.zoneLabel,
          active: row.active,
          conflictFlag: row.status === 'conflict',
          conflictNotes: row.status === 'conflict' ? row.reason : undefined,
          updatedAtIso: nowIso,
          isDemo: false,
        };
        updatedCount += 1;
      } else {
        liveServiceAreas.push({
          id: `area_${row.pinCode}`,
          cityId: city.id,
          cityName: city.name,
          state: city.state,
          pinCode: row.pinCode,
          zoneLabel: row.zoneLabel,
          neighbourhoods: [row.zoneLabel],
          active: row.active,
          conflictFlag: false,
          isDemo: false,
          updatedAtIso: nowIso,
        });
        createdCount += 1;
      }
    }

    syncLiveDatabase();

    res.json({
      mode: 'commit',
      createdCount,
      updatedCount,
      skippedInvalidCount: validation.invalidRows.length,
      skippedConflictCount: allowConflictOverride ? 0 : validation.conflictRows.length,
      validation,
      message: `CSV import completed: ${createdCount} new PIN(s) created, ${updatedCount} updated.`,
    });
  });

  // 2J. Admin Vendor Management (Register / Update Vendor)
  app.post('/api/admin/vendors', (req, res) => {
    const payload = req.body as Partial<Vendor>;
    if (!payload || !payload.displayName || !payload.phone || !payload.email) {
      res.status(400).json({
        error: 'Vendor display name, phone number, and login email are required.',
      });
      return;
    }

    const { password, passwordHash: _unusedPasswordHash, supportedAreaPins: _legacyAreas, ...vendorUpdates } = payload;
    if (password && !isStrongNewPortalPassword(password)) {
      res.status(400).json({ error: 'Set an individual password of at least 16 characters (or leave the password blank for Google sign-in).' });
      return;
    }
    const passwordHash = password ? hashVendorPassword(password) : undefined;
    const nowIso = new Date().toISOString();
    const existingIdx = payload.uid
      ? liveVendors.findIndex((v) => v.uid === payload.uid)
      : -1;

    if (existingIdx >= 0) {
      const current = liveVendors[existingIdx];
      liveVendors[existingIdx] = {
        ...current,
        ...vendorUpdates,
        password: undefined,
        passwordHash: passwordHash || current.passwordHash,
        uid: current.uid,
        vendorCode: current.vendorCode || generateUniqueVendorCode(liveVendors),
        updatedAtIso: nowIso,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('vendors', liveVendors[existingIdx].uid, liveVendors[existingIdx]);
      const { password: _legacy, passwordHash: _hash, ...vendor } = liveVendors[existingIdx];
      res.json({
        vendor,
        message: `Vendor "${liveVendors[existingIdx].displayName}" (${liveVendors[existingIdx].vendorCode}) updated.`,
      });
      return;
    }

    const vendorCode = generateUniqueVendorCode(liveVendors);
    const newVendor: Vendor = {
      uid: `vnd_${Date.now()}`,
      vendorCode,
      displayName: payload.displayName.trim(),
      businessName: payload.businessName?.trim() || `${payload.displayName.trim()} Services`,
      phone: payload.phone.trim(),
      email: payload.email.trim().toLowerCase(),
      passwordHash,
      status: payload.status || 'active',
      isAvailable: payload.isAvailable ?? true,
      supportedCityIds: payload.supportedCityIds || [],
      supportedAreaPins: [],
      supportedServiceIds:
        payload.supportedServiceIds || [],
      workingDays: payload.workingDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      workingHoursLabel: payload.workingHoursLabel || '08:00 AM – 08:00 PM',
      maxActiveJobs: Number(payload.maxActiveJobs || 6),
      activeAssignedJobs: 0,
      assignmentPriority: Number(payload.assignmentPriority || 1),
      experienceYearsLabel: payload.experienceYearsLabel || '4+ Years Experience',
      commissionPercent: Number(payload.commissionPercent ?? 18),
      kycNotes: payload.kycNotes || 'Registered by Main Admin.',
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      isDemo: false,
    };

    liveVendors.unshift(newVendor);
    syncLiveDatabase();
    void mirrorToFirestore('vendors', newVendor.uid, newVendor);
    const { password: _legacy, passwordHash: _hash, ...vendor } = newVendor;
    res.status(201).json({
      vendor: withoutVendorCredentials(vendor),
      message: `Vendor registered with ID ${newVendor.vendorCode}.`,
    });
  });

  // 2K. Admin Vendor Status (Approve, Reject, Suspend, Reactivate)
  app.post('/api/admin/vendors/:uid/status', (req, res) => {
    const { uid } = req.params;
    const { status, reason } = req.body as { status?: VendorStatus; reason?: string };
    const vendor = liveVendors.find((v) => v.uid === uid);
    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found.' });
      return;
    }
    if (
      !status ||
      !['active', 'pending', 'pending_verification', 'suspended', 'rejected'].includes(status)
    ) {
      res.status(400).json({ error: 'Valid vendor status is required.' });
      return;
    }

    vendor.status = status;
    if (reason) {
      vendor.kycNotes = `${vendor.kycNotes ? vendor.kycNotes + ' | ' : ''}Status -> ${status}: ${reason}`;
    }
    vendor.updatedAtIso = new Date().toISOString();

    // Immediately revoke any active sessions if vendor is suspended or rejected
    if (status !== 'active') {
      for (const [tokenKey, sessionVal] of activeVendorSessions.entries()) {
        if (sessionVal.uid === vendor.uid) {
          activeVendorSessions.delete(tokenKey);
        }
      }
    }

    syncLiveDatabase();
    void mirrorToFirestore('vendors', vendor.uid, vendor);
    res.json({
      vendor: withoutVendorCredentials(vendor),
      message: `Vendor ${vendor.displayName} (${vendor.vendorCode}) status updated to ${status}.`,
    });
  });

  // 2L. Admin Trigger Vendor Password Setup / Reset
  app.post('/api/admin/vendors/:uid/reset-password', (req, res) => {
    const { uid } = req.params;
    const vendor = liveVendors.find((v) => v.uid === uid);
    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found.' });
      return;
    }

    const nowIso = new Date().toISOString();
    vendor.passwordResetRequestedAtIso = nowIso;
    vendor.updatedAtIso = nowIso;

    liveNotifications.unshift({
      id: `notif_${Date.now()}`,
      recipientRole: 'vendor',
      recipientUid: vendor.uid,
      title: 'Password Setup / Reset Triggered',
      message: `Main Admin initiated a secure password reset for your login identity (${vendor.email}).`,
      type: 'system_alert',
      read: false,
      createdAtIso: nowIso,
    });

    syncLiveDatabase();
    void mirrorToFirestore('vendors', vendor.uid, vendor);

    res.json({
      vendor: withoutVendorCredentials(vendor),
      message: `Reset request recorded for ${vendor.vendorCode}. No email was sent.`,
    });
  });

  // 2L-2. Admin Vendor Deletion
  app.delete('/api/admin/vendors/:uid', (req, res) => {
    const { uid } = req.params;
    const vendorIdx = liveVendors.findIndex((v) => v.uid === uid);
    if (vendorIdx < 0) {
      res.status(404).json({ error: 'Vendor not found.' });
      return;
    }
    const removedVendor = liveVendors[vendorIdx];
    liveVendors.splice(vendorIdx, 1);

    // Unassign from any bookings that were assigned to this vendor
    for (const b of liveBookings) {
      if (b.assignedVendorUid === uid) {
        b.assignedVendorUid = undefined as any;
        b.assignedVendorName = undefined as any;
        if (b.status === 'assigned_to_vendor') {
          b.status = 'requested';
        }
        b.updatedAtIso = new Date().toISOString();
      }
    }

    // Clean up from service areas
    for (const area of liveServiceAreas) {
      if (area.assignedVendorUids && area.assignedVendorUids.includes(uid)) {
        area.assignedVendorUids = area.assignedVendorUids.filter((u) => u !== uid);
      }
    }

    // Revoke any active sessions
    for (const [tokenKey, sessionVal] of activeVendorSessions.entries()) {
      if (sessionVal.uid === uid) {
        activeVendorSessions.delete(tokenKey);
      }
    }

    syncLiveDatabase();
    void deleteFromFirestore('vendors', uid);

    res.json({
      success: true,
      message: `Vendor "${removedVendor.displayName}" (${removedVendor.vendorCode}) deleted permanently.`,
      deletedUid: uid,
    });
  });

  // 2M. Admin Booking Vendor Assignment (Manual or Auto-Dispatch)
  app.post('/api/admin/bookings/:id/assign', (req, res) => {
    const { id } = req.params;
    const { vendorUid, autoAssign, note } = req.body as {
      vendorUid?: string;
      autoAssign?: boolean;
      note?: string;
    };

    const booking = liveBookings.find((b) => b.id === id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (!['pending_admin_assignment','assigned_to_vendor','vendor_rejected'].includes(booking.status)) {
      res.status(409).json({ error: 'Only pending or unaccepted bookings can be assigned.' });
      return;
    }
    const oldVendor = liveVendors.find(v => v.uid === booking.assignedVendorUid);
    const service = liveServices.find(item => item.id === booking.serviceId && item.status === 'published');
    const eligibleVendors = service && publicCities().some(city => city.id === booking.cityId)
      ? evaluateVendorsForSlotAndService({
          service, variantId: booking.variantId, cityId: booking.cityId,
          scheduledDate: booking.scheduledDate || booking.preferredDate,
          timeWindow: booking.timeWindow || booking.preferredSlot,
          vendors: findEligibleVendorsForBooking({ ...booking, pinCode: undefined }, publicPartners()),
          existingBookings: liveBookings.filter(item => item.id !== booking.id),
          priceOverrides: publicPrices(),
          expectedUnitPricePaise: (booking.priceSnapshot || booking.quoteSnapshot).baseServicePaise,
        }).filter(result => result.eligible).map(result => result.vendor)
      : [];
    let chosenVendor: Vendor | undefined;

    if (autoAssign) {
      const eligible = eligibleVendors;
      if (eligible.length === 0) {
        res.status(400).json({
          error: `No active, available vendor with capacity covers ${booking.cityName} for "${booking.serviceTitle}".`,
        });
        return;
      }
      chosenVendor = eligible[0];
    } else {
      chosenVendor = eligibleVendors.find((v) => v.uid === vendorUid);
      if (!chosenVendor) {
        res.status(400).json({ error: 'Selected vendor is not configured or available for this booking.' });
        return;
      }
    }

    const prevStatus = booking.status;
    const nowIso = new Date().toISOString();

    if (oldVendor?.uid !== chosenVendor.uid) {
      if (oldVendor) oldVendor.activeAssignedJobs = Math.max(0, oldVendor.activeAssignedJobs - 1);
      chosenVendor.activeAssignedJobs += 1;
    }
    booking.assignedVendorUid = chosenVendor.uid;
    booking.assignedVendorName = chosenVendor.displayName;
    booking.status = 'assigned_to_vendor';
    booking.vendorRejectionReason = null;
    booking.updatedAtIso = nowIso;

    const event: BookingEvent = {
      id: `evt_${Date.now()}`,
      bookingId: booking.id,
      actorUid: 'admin_main',
      actorRole: 'admin',
      actorName: 'Main Admin Dispatch',
      fromStatus: prevStatus,
      toStatus: 'assigned_to_vendor',
      note:
        note ||
        `${autoAssign ? 'Auto-dispatched' : 'Manually assigned'} to ${chosenVendor.displayName} (${chosenVendor.vendorCode || chosenVendor.uid}).`,
      createdAtIso: nowIso,
    };
    liveBookingEvents.unshift(event);

    liveNotifications.unshift({
      id: `notif_${Date.now()}`,
      recipientRole: 'vendor',
      recipientUid: chosenVendor.uid,
      bookingId: booking.id,
      title: `New Booking Assigned · ${booking.bookingNumber}`,
      message: `${booking.serviceTitle} (${booking.variantName}) in ${booking.cityName} for ${booking.preferredDate} (${booking.preferredSlot}).`,
      type: 'vendor_assigned',
      read: false,
      createdAtIso: nowIso,
    });

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);

    res.json({
      booking,
      event,
      message: `Booking ${booking.bookingNumber} assigned to ${chosenVendor.displayName}.`,
    });
  });

  // 2N. Admin Booking Status Override, Reschedule & Refund
  app.post('/api/admin/bookings/:id/record-payment', (req, res) => {
    const booking = liveBookings.find(item => item.id === req.params.id);
    if (!booking || booking.status !== 'completed' || booking.paymentMethod !== 'pay_after_service') {
      res.status(409).json({ error: 'Payment can be recorded only for a completed pay-after-service booking.' });
      return;
    }
    if (booking.servicePaymentReceipt) {
      res.json({ booking, duplicatePrevented: true }); return;
    }
    const method = req.body?.method as ServicePaymentReceipt['method'];
    const amount = booking.priceSnapshot?.finalTotalPaise ?? booking.quoteSnapshot.finalTotalPaise;
    if (req.body?.confirmedCollected !== true || !['cash','upi','card','other'].includes(method) ||
        !Number.isSafeInteger(amount) || amount <= 0 || req.body?.amountPaise !== amount ||
        ['refunded','refund_pending','partial_refund'].includes(booking.paymentStatus)) {
      res.status(400).json({ error: 'Confirm you collected the full recorded amount and select the actual payment method.' });
      return;
    }
    const oldStatus = booking.paymentStatus;
    const oldUpdated = booking.updatedAtIso;
    booking.servicePaymentReceipt = { reference: `RCPT-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
      receivedAtIso: new Date().toISOString(), amountPaise: amount, method };
    booking.paymentStatus = 'paid';
    booking.updatedAtIso = booking.servicePaymentReceipt.receivedAtIso;
    const event: BookingEvent = { id: crypto.randomUUID(), bookingId: booking.id, bookingCode: booking.bookingCode,
      actorUid: 'admin_dispatch', actorRole: 'admin', actorName: 'TankmanPro Operations', fromStatus: booking.status,
      toStatus: booking.status, eventType: 'payment_recorded', note: 'Full pay-after-service settlement recorded.',
      createdAtIso: booking.updatedAtIso };
    liveBookingEvents.unshift(event);
    try { syncLiveDatabase(); } catch {
      delete booking.servicePaymentReceipt; booking.updatedAtIso = oldUpdated; booking.paymentStatus = oldStatus;
      liveBookingEvents.shift(); res.status(503).json({ error: 'Payment record could not be saved.' }); return;
    }
    void mirrorToFirestore('bookings', booking.id, booking);
    res.json({ booking });
  });

  app.post('/api/admin/bookings/:id/status', (req, res) => {
    const { id } = req.params;
    const {
      status,
      paymentStatus,
      preferredDate,
      preferredSlot,
      note,
    } = req.body as {
      status?: BookingStatus;
      paymentStatus?: PaymentStatus;
      preferredDate?: string;
      preferredSlot?: string;
      note?: string;
    };

    const booking = liveBookings.find((b) => b.id === id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (paymentStatus === 'paid' && booking.paymentMethod === 'pay_after_service' && !booking.servicePaymentReceipt) {
      res.status(400).json({ error: 'Record the actual collected payment using the payment receipt action.' });
      return;
    }
    const prevStatus = booking.status;
    const nowIso = new Date().toISOString();

    if (status) {
      booking.status = status;
      if (status === 'refunded') {
        booking.paymentStatus = 'refunded';
      }
    }
    if (paymentStatus) {
      booking.paymentStatus = paymentStatus;
    }
    if (preferredDate) {
      booking.preferredDate = preferredDate;
    }
    if (preferredSlot) {
      booking.preferredSlot = preferredSlot;
    }
    booking.updatedAtIso = nowIso;

    const event: BookingEvent = {
      id: `evt_${Date.now()}`,
      bookingId: booking.id,
      actorUid: 'admin_main',
      actorRole: 'admin',
      actorName: 'Main Admin',
      fromStatus: prevStatus,
      toStatus: booking.status,
      note:
        note ||
        `Status updated to ${booking.status} (Payment: ${booking.paymentStatus}, Slot: ${booking.preferredDate} ${booking.preferredSlot}).`,
      createdAtIso: nowIso,
    };
    liveBookingEvents.unshift(event);

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);

    res.json({
      booking,
      event,
      message: `Booking ${booking.bookingNumber} updated to ${booking.status}.`,
    });
  });

  // 2N-1. Clear All Booking History & Reset Operational Records
  app.delete('/api/admin/bookings/clear-all', (_req, res) => {
    const count = liveBookings.length;
    liveBookings = [];
    liveBookingEvents = [];
    liveNotifications = liveNotifications.filter((n) => !n.bookingId);
    for (const v of liveVendors) {
      v.activeAssignedJobs = 0;
    }
    syncLiveDatabase();
    res.json({
      success: true,
      clearedCount: count,
      message: `All booking history (${count} bookings) and associated event logs have been cleared.`,
    });
  });

  // 2N-2. Admin Single Booking Deletion
  app.delete('/api/admin/bookings/:id', (req, res) => {
    const { id } = req.params;
    const bkIdx = liveBookings.findIndex((b) => b.id === id);
    if (bkIdx < 0) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    const target = liveBookings[bkIdx];

    // Decrement vendor active job count if assigned
    if (target.assignedVendorUid) {
      const vnd = liveVendors.find((v) => v.uid === target.assignedVendorUid);
      if (vnd && vnd.activeAssignedJobs > 0) {
        vnd.activeAssignedJobs = Math.max(0, vnd.activeAssignedJobs - 1);
      }
    }

    liveBookings.splice(bkIdx, 1);
    // Remove related events and notifications
    liveBookingEvents = liveBookingEvents.filter((e) => e.bookingId !== id);
    liveNotifications = liveNotifications.filter((n) => n.bookingId !== id);

    syncLiveDatabase();
    void deleteFromFirestore('bookings', id);

    res.json({
      success: true,
      message: `Booking ${target.bookingNumber} deleted permanently.`,
      deletedId: id,
    });
  });

  // 2O. Admin Website CMS Settings & Coupons
  app.post('/api/admin/cms', (req, res) => {
    const payload = req.body as Partial<CmsSettings>;
    liveCmsSettings = {
      ...liveCmsSettings,
      ...payload,
      id: 'global',
      updatedAtIso: new Date().toISOString(),
    };
    syncLiveDatabase();
    void mirrorToFirestore('cms_settings', 'global', liveCmsSettings);
    res.json({
      cmsSettings: liveCmsSettings,
      message: 'Website CMS content updated and published to storefront.',
    });
  });

  app.post('/api/admin/coupons', (req, res) => {
    const payload = req.body as Partial<Coupon>;
    if (!payload || !payload.code) {
      res.status(400).json({ error: 'Coupon code is required.' });
      return;
    }

    const code = payload.code.trim().toUpperCase();
    const existingIdx = liveCoupons.findIndex(
      (c) => (payload.id && c.id === payload.id) || c.code.toUpperCase() === code
    );

    if (existingIdx >= 0) {
      liveCoupons[existingIdx] = {
        ...liveCoupons[existingIdx],
        ...payload,
        code,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('coupons', liveCoupons[existingIdx].id, liveCoupons[existingIdx]);
      res.json({
        coupon: liveCoupons[existingIdx],
        message: `Coupon ${code} updated.`,
      });
      return;
    }

    const newCoupon: Coupon = {
      id: `cpn_${Date.now()}`,
      code,
      internalName: payload.internalName || `${code} Promo`,
      description: payload.description || `Promotional discount code ${code}`,
      discountType: payload.discountType || 'fixed',
      discountValue: Number(payload.discountValue || 10000),
      maxDiscountCapPaise: payload.maxDiscountCapPaise,
      minOrderSubtotalPaise: Number(payload.minOrderSubtotalPaise || 49900),
      validFromIso: payload.validFromIso || '2025-01-01T00:00:00.000Z',
      validUntilIso: payload.validUntilIso || '2027-12-31T23:59:59.000Z',
      applicableCityIds: payload.applicableCityIds || [],
      applicableServiceIds: payload.applicableServiceIds || [],
      currentRedemptions: 0,
      perCustomerLimit: 1,
      newCustomerOnly: false,
      active: payload.active ?? true,
      isDemo: false,
    };
    liveCoupons.push(newCoupon);
    syncLiveDatabase();
    void mirrorToFirestore('coupons', newCoupon.id, newCoupon);
    res.status(201).json({
      coupon: newCoupon,
      message: `Coupon ${code} created.`,
    });
  });

  app.delete('/api/admin/coupons/:id', (req, res) => {
    const couponId = req.params.id;
    const index = liveCoupons.findIndex(
      (c) =>
        c.id === couponId ||
        c.code.toUpperCase() === String(couponId).toUpperCase()
    );
    if (index === -1) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    const removed = liveCoupons.splice(index, 1)[0];
    syncLiveDatabase();
    void deleteFromFirestore('coupons', removed.id);
    res.json({
      ok: true,
      message: `Coupon "${removed.code}" deleted permanently.`,
      deletedId: removed.id,
    });
  });

  app.post('/api/admin/notifications/read', (req, res) => {
    const { id } = req.body as { id?: string };
    for (const n of liveNotifications) {
      if (!id || n.id === id) {
        n.read = true;
      }
    }
    syncLiveDatabase();
    res.json({ notifications: liveNotifications });
  });

  // ============================================================================
  // 3. PHASE 2 — PARTNER VENDOR PORTAL ROUTES (/api/vendor/*)
  // ============================================================================

  // Partner sign-in requires verified Google identity or individually configured credentials.
  app.post('/api/vendor/session', authRateLimiter, async (req, res) => {
    const { emailOrCode, email, password, firebaseIdToken } = req.body || {};
    const identity = firebaseIdToken ? await verifyFirebaseIdentity(firebaseIdToken) : null;
    const identifier = String(emailOrCode || email || '').trim().toLowerCase();
    const matchedVendor = liveVendors.filter(isRealVendor).find(vendor => identity
      ? vendor.email?.toLowerCase() === identity.email
      : Boolean(identifier) && [vendor.email, vendor.vendorCode].some(v => v?.toLowerCase() === identifier));
    if (!matchedVendor || (!identity && (firebaseIdToken || typeof password !== 'string' ||
        !verifyVendorPassword(password, matchedVendor.passwordHash)))) {
      res.status(401).json({ authorized: false, code: 'INVALID_VENDOR_CREDENTIALS',
        error: 'Partner sign-in failed. Use your verified Google account or individual partner password.' });
      return;
    }
    if (matchedVendor.status !== 'active') {
      res.status(403).json({ authorized: false, code: 'VENDOR_NOT_ACTIVE', error: 'This partner account is not active.' });
      return;
    }
    const token = newSessionToken();
    const vendor = vendorPortalView(matchedVendor);
    const session = { uid: vendor.uid, vendorCode: vendor.vendorCode || vendor.uid,
      email: vendor.email || '', displayName: vendor.displayName, role: 'vendor' as const,
      issuedAtIso: new Date().toISOString() };
    activeVendorSessions.set(token, session);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ authorized: true, token, vendor, session });
  });

  // 3C. Partner Password Reset Request from Login Screen
  app.post('/api/vendor/request-password-reset', authRateLimiter, (req, res) => {
    const identifier = String(req.body?.emailOrCode || '').trim().toLowerCase();
    if (!identifier) {
      res.status(400).json({ error: 'Please enter your registered Partner Email or Vendor ID.' });
      return;
    }

    const matchedVendor = liveVendors.find(
      (v) =>
        (v.email || '').toLowerCase() === identifier ||
        (v.vendorCode || '').toLowerCase() === identifier
    );

    const nowIso = new Date().toISOString();
    if (matchedVendor) {
      matchedVendor.passwordResetRequestedAtIso = nowIso;
      liveNotifications.unshift({
        id: `notif_${Date.now()}`,
        recipientRole: 'admin',
        recipientUid: 'ALL_ADMINS',
        title: `Vendor Password Reset Request · ${matchedVendor.vendorCode}`,
        message: `${matchedVendor.displayName} (${matchedVendor.email}) requested a credential reset from /vendor/login.`,
        type: 'system_alert',
        read: false,
        createdAtIso: nowIso,
      });
      syncLiveDatabase();
    }

    res.json({
      success: true,
      message:
        'Password reset request logged and routed to TankmanPro Main Admin Dispatch for identity verification.',
    });
  });

  // 3D. Strict Vendor RBAC & Immediate Suspension Enforcement Middleware
  app.use('/api/vendor', (req, res, next) => {
    if (
      (req.path === '/session' && req.method === 'POST') ||
      (req.path === '/request-password-reset' && req.method === 'POST')
    ) {
      next();
      return;
    }

    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = token ? activeVendorSessions.get(token) : undefined;

    if (!session || !isCurrentSession(session.issuedAtIso)) {
      activeVendorSessions.delete(token);
      res.status(401).json({
        authorized: false,
        code: 'VENDOR_SESSION_REQUIRED',
        error: 'Unauthorized: Please sign in at /vendor/login with your Partner credentials.',
      });
      return;
    }

    const vendor = liveVendors.find((v) => v.uid === session.uid);
    if (!vendor || vendor.status !== 'active' || !isRealVendor(vendor)) {
      activeVendorSessions.delete(token);
      res.status(403).json({
        authorized: false,
        code: 'VENDOR_SUSPENDED_OR_REVOKED',
        error:
          'Access immediately disabled: Your Partner Vendor account is no longer active or has been suspended by Main Admin.',
      });
      return;
    }

    // Attach verified vendor to res.locals
    res.locals.vendor = vendor;
    next();
  });

  // 3E. Fetch Authenticated Vendor's Scoped Operational State
  app.get('/api/vendor/state', (_req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const todayDateStr = new Date().toISOString().slice(0, 10);

    // Only individually assigned jobs are visible; new jobs also require the assigned city and service.
    const rawAssignedBookings = liveBookings.filter(booking => vendorMayManageBooking(vendor, booking));
    const sanitizedBookings = rawAssignedBookings
      .map((b) => sanitizeBookingForVendorView(b, vendor.uid))
      .filter((b): b is NonNullable<typeof b> => b !== null);

    const assignedBookingIds = new Set(sanitizedBookings.filter(b => b.piiRevealed).map(b => b.id));
    const scopedEvents = liveBookingEvents.filter((e) => assignedBookingIds.has(e.bookingId));
    const scopedNotifications = liveNotifications.filter(
      (n) => n.recipientRole === 'vendor' && n.recipientUid === vendor.uid
    );

    const assignedCities = liveCities.filter((c) => vendor.supportedCityIds.includes(c.id));
    const assignedServices = liveServices.filter((s) =>
      vendor.supportedServiceIds.includes(s.id)
    );

    const vendorPriceOverrides = livePriceOverrides.filter(
      (po) =>
        po.vendorUid === vendor.uid ||
        (!po.vendorUid && vendor.supportedCityIds.includes(po.cityId))
    );

    const metrics = computeVendorDashboardMetrics({
      bookings: liveBookings,
      vendor,
      todayDateStr,
    });

    res.json({
      vendor: vendorPortalView(vendor),
      metrics,
      bookings: sanitizedBookings,
      bookingEvents: scopedEvents,
      notifications: scopedNotifications,
      assignedCities,
      assignedServices,
      vendorPriceOverrides,
    });
  });

  // 3F. Vendor Booking Lifecycle Transition (Accept, Reject/Reassign, Start, Complete)
  app.post('/api/vendor/bookings/:id/transition', (req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const { id } = req.params;
    const { targetStatus, reason, executionNote, subStatus } = req.body as {
      targetStatus?: BookingStatus;
      reason?: string;
      executionNote?: string;
      subStatus?: BookingSubStatus;
    };

    const booking = liveBookings.find((b) => b.id === id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    // Strict RBAC check: Vendor cannot view or modify another vendor's booking
    if (!vendorMayManageBooking(vendor, booking)) {
      res.status(403).json({
        error: 'Forbidden: You can only update bookings explicitly assigned to your Partner account.',
      });
      return;
    }

    if (!targetStatus) {
      res.status(400).json({ error: 'targetStatus is required.' });
      return;
    }

    const validation = validateVendorJobTransition({
      currentStatus: booking.status,
      targetStatus,
      reason,
    });

    if (!validation.allowed) {
      res.status(400).json({ error: validation.error });
      return;
    }

    const prevStatus = booking.status;
    const nowIso = new Date().toISOString();

    booking.status = targetStatus;
    booking.updatedAtIso = nowIso;

    if (targetStatus === 'vendor_accepted') {
      booking.subStatus = subStatus || 'en_route';
      booking.vendorRejectionReason = null;
    } else if (targetStatus === 'in_progress') {
      booking.subStatus = subStatus || 'working';
    } else if (targetStatus === 'completed') {
      booking.subStatus = null;
    } else if (targetStatus === 'vendor_rejected') {
      booking.subStatus = null;
      booking.vendorRejectionReason = String(reason || '').trim();
    }

    if (executionNote && executionNote.trim().length > 0) {
      booking.vendorExecutionNotes.push(executionNote.trim());
    }

    const eventNote =
      targetStatus === 'vendor_rejected'
        ? `Vendor requested reassignment / rejected job: ${String(reason || '').trim()}`
        : executionNote?.trim() ||
          `Vendor updated job status from ${prevStatus} to ${targetStatus}.`;

    const event: BookingEvent = {
      id: `evt_${Date.now()}`,
      bookingId: booking.id,
      actorUid: vendor.uid,
      actorRole: 'vendor',
      actorName: vendor.displayName,
      fromStatus: prevStatus,
      toStatus: targetStatus,
      note: eventNote,
      createdAtIso: nowIso,
    };
    liveBookingEvents.unshift(event);

    // Notify Main Admin
    const adminNotifType =
      targetStatus === 'vendor_accepted'
        ? 'vendor_accepted'
        : targetStatus === 'vendor_rejected'
          ? 'vendor_rejected'
          : targetStatus === 'in_progress'
            ? 'job_started'
            : 'job_completed';

    liveNotifications.unshift({
      id: `notif_${Date.now()}`,
      recipientRole: 'admin',
      recipientUid: 'ALL_ADMINS',
      bookingId: booking.id,
      title: `Vendor ${targetStatus.replace(/_/g, ' ').toUpperCase()} · ${booking.bookingNumber}`,
      message: `${vendor.displayName} (${vendor.vendorCode}) transitioned ${booking.bookingNumber} (${booking.serviceTitle} in ${booking.cityName}) to ${targetStatus}.${reason ? ` Reason: ${reason}` : ''}`,
      type: adminNotifType,
      read: false,
      createdAtIso: nowIso,
    });

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);

    res.json({
      booking: sanitizeBookingForVendorView(booking, vendor.uid),
      event,
      message:
        targetStatus === 'vendor_accepted'
          ? `Booking ${booking.bookingNumber} accepted! Customer contact and full address are now unlocked.`
          : targetStatus === 'vendor_rejected'
            ? `Booking ${booking.bookingNumber} flagged for Admin reassignment.`
            : targetStatus === 'in_progress'
              ? `Job ${booking.bookingNumber} marked In Progress.`
              : `Job ${booking.bookingNumber} marked Completed!`,
    });
  });

  // 3G. Vendor Field Sub-Status & Execution Note Append
  app.post('/api/vendor/bookings/:id/substatus', (req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const { id } = req.params;
    const { subStatus, executionNote } = req.body as {
      subStatus?: BookingSubStatus;
      executionNote?: string;
    };

    const booking = liveBookings.find((b) => b.id === id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (!vendorMayManageBooking(vendor, booking)) {
      res.status(403).json({
        error: 'Forbidden: You can only update bookings assigned to your Partner account.',
      });
      return;
    }

    if (
      booking.status !== 'vendor_accepted' &&
      booking.status !== 'in_progress' &&
      booking.status !== 'completed'
    ) {
      res.status(400).json({
        error: 'Please accept the booking before adding field execution updates.',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    if (subStatus !== undefined) {
      booking.subStatus = subStatus;
    }
    if (executionNote && executionNote.trim().length > 0) {
      booking.vendorExecutionNotes.push(executionNote.trim());
    }
    booking.updatedAtIso = nowIso;

    const event: BookingEvent = {
      id: `evt_${Date.now()}`,
      bookingId: booking.id,
      actorUid: vendor.uid,
      actorRole: 'vendor',
      actorName: vendor.displayName,
      fromStatus: booking.status,
      toStatus: booking.status,
      note:
        executionNote?.trim() ||
        `Field crew status updated to "${subStatus || 'standard'}".`,
      createdAtIso: nowIso,
    };
    liveBookingEvents.unshift(event);

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);

    res.json({
      booking: sanitizeBookingForVendorView(booking, vendor.uid),
      event,
      message: `Field log updated for ${booking.bookingNumber}.`,
    });
  });

  // 3H. Vendor Availability & Shift Hours Update (Scoped strictly to own profile)
  app.post('/api/vendor/availability', (req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const { isAvailable, workingHoursLabel, workingDays, maxActiveJobs } = req.body as {
      isAvailable?: boolean;
      workingHoursLabel?: string;
      workingDays?: string[];
      maxActiveJobs?: number;
    };

    if (typeof isAvailable === 'boolean') {
      vendor.isAvailable = isAvailable;
    }
    if (typeof workingHoursLabel === 'string' && workingHoursLabel.trim().length > 0) {
      vendor.workingHoursLabel = workingHoursLabel.trim();
    }
    if (Array.isArray(workingDays) && workingDays.length > 0) {
      vendor.workingDays = workingDays;
    }
    if (typeof maxActiveJobs === 'number' && maxActiveJobs >= 1 && maxActiveJobs <= 20) {
      vendor.maxActiveJobs = Math.round(maxActiveJobs);
    }
    vendor.updatedAtIso = new Date().toISOString();

    syncLiveDatabase();
    void mirrorToFirestore('vendors', vendor.uid, vendor);

    res.json({
      vendor,
      message: `Partner availability updated (${vendor.isAvailable ? 'Online & Accepting Dispatch' : 'Offline / Shift Paused'}).`,
    });
  });

  // 3I. Vendor-Specific Rate Card Override Submission (Scoped to assigned services & cities)
  app.post('/api/vendor/price-overrides', (req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const { serviceId, variantId, cityId, amountPaise } = req.body as {
      serviceId?: string;
      variantId?: string;
      cityId?: string;
      amountPaise?: number;
    };

    if (!serviceId || !variantId || !cityId || typeof amountPaise !== 'number' || amountPaise < 4900) {
      res.status(400).json({
        error: 'Valid serviceId, variantId, cityId, and amountPaise (minimum ₹49) are required.',
      });
      return;
    }

    if (!vendor.supportedCityIds.includes(cityId)) {
      res.status(403).json({
        error: 'Forbidden: You can only configure rates for cities assigned to your Partner account.',
      });
      return;
    }

    if (!vendor.supportedServiceIds.includes(serviceId)) {
      res.status(403).json({
        error: 'Forbidden: You can only configure rates for services assigned to your Partner account.',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const existingIdx = livePriceOverrides.findIndex(
      (po) =>
        po.serviceId === serviceId &&
        po.variantId === variantId &&
        po.cityId === cityId &&
        po.vendorUid === vendor.uid
    );

    if (existingIdx >= 0) {
      livePriceOverrides[existingIdx] = {
        ...livePriceOverrides[existingIdx],
        amountPaise: Math.round(amountPaise),
        active: true,
        approvalStatus: 'approved',
        updatedByUid: vendor.uid,
        updatedAtIso: nowIso,
        isDemo: false,
      };
      syncLiveDatabase();
      void mirrorToFirestore('price_overrides', livePriceOverrides[existingIdx].id, livePriceOverrides[existingIdx]);
      res.json({
        priceOverride: livePriceOverrides[existingIdx],
        message: 'Your Partner service rate has been updated.',
      });
      return;
    }

    const created: PriceOverride = {
      id: `po_vnd_${Date.now()}`,
      serviceId,
      variantId,
      cityId,
      vendorUid: vendor.uid,
      amountPaise: Math.round(amountPaise),
      currency: 'INR',
      approvalStatus: 'approved',
      active: true,
      updatedByUid: vendor.uid,
      updatedAtIso: nowIso,
      isDemo: false,
    };
    livePriceOverrides.push(created);
    syncLiveDatabase();
    void mirrorToFirestore('price_overrides', created.id, created);

    res.status(201).json({
      priceOverride: created,
      message: 'New Partner service rate saved.',
    });
  });

  // 3J. Mark Vendor Notifications Read
  app.post('/api/vendor/notifications/read', (req, res) => {
    const vendor = res.locals.vendor as Vendor;
    const { id } = req.body as { id?: string };
    for (const n of liveNotifications) {
      if (n.recipientRole === 'vendor' && n.recipientUid === vendor.uid) {
        if (!id || n.id === id) {
          n.read = true;
        }
      }
    }
    syncLiveDatabase();
    res.json({
      notifications: liveNotifications.filter(
        (n) => n.recipientRole === 'vendor' && n.recipientUid === vendor.uid
      ),
    });
  });

  // 4. Production-Ready Razorpay Payment Gateway & Webhook Engine
  // 4A. Payment Config & Mode Check
  app.get('/api/payments/config', (_req, res) => {
    const keys = getLiveRazorpayKeys();
    res.json({ ok: true, enabled: Boolean(keys), configured: Boolean(keys), keyId: keys?.keyId ?? null,
      mode: keys ? 'live' : 'disabled' });
  });

  // 4B. Razorpay Order Creation
  app.post('/api/payments/razorpay/create-order', async (req, res) => {
    try {
      const {
        bookingId,
        bookingCode,
        amountPaise,
        customerName,
        customerEmail,
        customerPhone,
        serviceTitle,
      } = req.body || {};

      if (!amountPaise || typeof amountPaise !== 'number' || amountPaise <= 0) {
        res.status(400).json({ ok: false, error: 'Valid amountPaise is required.' });
        return;
      }

      const keys = getLiveRazorpayKeys();
      if (!keys) {
        res.status(503).json({ ok: false, error: PUBLIC_RAZORPAY_DISABLED });
        return;
      }
      const { keyId, keySecret } = keys;

      // Associate with live booking if bookingId or bookingCode provided
      const booking = liveBookings.find(
        (b) =>
          b.id === bookingId ||
          b.bookingCode === bookingCode ||
          b.bookingNumber === bookingCode
      );

      if (!booking || booking.paymentMethod !== 'razorpay_online' ||
          booking.quoteSnapshot.finalTotalPaise !== amountPaise || booking.paymentStatus === 'paid') {
        res.status(400).json({ ok: false, error: 'No matching unpaid booking for this amount.' });
        return;
      }

      {
        // Live key call to official Razorpay API
        const basicAuth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const receipt = (
          booking?.bookingCode ||
          booking?.bookingNumber ||
          `rcpt_${Date.now()}`
        ).slice(0, 40);

        const rzpResponse = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: Math.round(amountPaise),
            currency: 'INR',
            receipt,
            notes: {
              bookingId: booking?.id || bookingId || '',
              customerPhone: customerPhone || booking?.customerPhone || '',
              serviceTitle: serviceTitle || booking?.serviceTitle || '',
            },
          }),
        });

        if (!rzpResponse.ok) {
          const errData = await rzpResponse.json().catch(() => ({}));
          res.status(rzpResponse.status).json({
            ok: false,
            error:
              errData?.error?.description || 'Razorpay order creation failed.',
            details: errData,
          });
          return;
        }

        const rzpOrder = await rzpResponse.json();
        if (booking) {
          booking.razorpayOrderId = rzpOrder.id;
          booking.paymentStatus = 'created';
          syncLiveDatabase();
          void mirrorToFirestore('bookings', booking.id, booking);
        }

        res.json({
          ok: true,
          orderId: rzpOrder.id,
          amount: rzpOrder.amount,
          currency: rzpOrder.currency,
          keyId,
          isSimulated: false,
        });
      }
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        error: err?.message || 'Server error creating Razorpay order.',
      });
    }
  });

  // 4C. Razorpay Client Payment Verification
  app.post('/api/payments/razorpay/verify', (req, res) => {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      bookingId,
      bookingCode,
    } = req.body || {};

    if (!razorpay_order_id || !razorpay_payment_id) {
      res.status(400).json({
        ok: false,
        error: 'Missing razorpay_order_id or razorpay_payment_id.',
      });
      return;
    }

    const keys = getLiveRazorpayKeys();
    if (!keys) {
      res.status(503).json({ ok: false, error: PUBLIC_RAZORPAY_DISABLED });
      return;
    }

    {
      const isValid = verifyRazorpayPaymentSignature({
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        signature: razorpay_signature || '',
        secret: keys.keySecret,
      });

      if (!isValid) {
        res.status(400).json({
          ok: false,
          error: 'Invalid payment signature. Verification failed.',
        });
        return;
      }
    }

    const booking = liveBookings.find(b => b.razorpayOrderId === razorpay_order_id &&
      (!bookingId || b.id === bookingId) && (!bookingCode || b.bookingCode === bookingCode));
    if (!booking) {
      res.status(404).json({ ok: false, error: 'No matching payment order.' });
      return;
    }

    if (booking) {
      booking.paymentStatus = 'paid';
      booking.paymentMethod = 'razorpay_online';
      booking.razorpayOrderId = razorpay_order_id;
      booking.razorpayPaymentId = razorpay_payment_id;
      booking.updatedAtIso = new Date().toISOString();

      const payEvent: BookingEvent = {
        id: `ev_pay_${Date.now()}`,
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        actorUid: 'system_razorpay',
        actorRole: 'system',
        actorName: 'Razorpay Gateway',
        fromStatus: booking.status,
        toStatus: booking.status,
        eventType: 'payment_verified',
        note: `Online payment of ${formatPaiseToInr(booking.quoteSnapshot.finalTotalPaise)} captured successfully (Payment ID: ${razorpay_payment_id}).`,
        createdAtIso: new Date().toISOString(),
      };
      liveBookingEvents.unshift(payEvent);

      const notif: PortalNotification = {
        id: `notif_pay_${Date.now()}`,
        recipientRole: 'admin',
        title: 'Payment Received (Razorpay)',
        message: `${formatPaiseToInr(booking.quoteSnapshot.finalTotalPaise)} paid online for booking ${booking.bookingNumber}.`,
        type: 'system_alert',
        severity: 'success',
        read: false,
        createdAtIso: new Date().toISOString(),
      };
      liveNotifications.unshift(notif);

      syncLiveDatabase();
      void mirrorToFirestore('bookings', booking.id, booking);
    }

    res.json({
      ok: true,
      verified: true,
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      booking,
    });
  });

  // 4D. Razorpay Official Webhook Handler (Raw-body HMAC verification & Idempotent)
  app.post('/api/payments/razorpay/webhook', (req: any, res) => {
    const signature = req.headers['x-razorpay-signature'] as string | undefined;
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

    if (!webhookSecret || !getLiveRazorpayKeys()) {
      res.status(503).json({ ok: false, error: PUBLIC_RAZORPAY_DISABLED });
      return;
    }
    {
      if (!signature) {
        res.status(400).json({ ok: false, error: 'Missing x-razorpay-signature header.' });
        return;
      }
      const rawBody = req.rawBody || JSON.stringify(req.body);
      const isSignatureValid = verifyRazorpayWebhookSignature({
        rawBody,
        signature,
        webhookSecret,
      });

      if (!isSignatureValid) {
        res.status(400).json({ ok: false, error: 'Invalid webhook HMAC signature.' });
        return;
      }
    }

    const event = req.body?.event;
    const payload = req.body?.payload;
    const paymentEntity = payload?.payment?.entity;
    const orderEntity = payload?.order?.entity;
    const refundEntity = payload?.refund?.entity;

    // Idempotency: avoid processing identical event IDs multiple times
    const eventId =
      (req.headers['x-razorpay-event-id'] as string) ||
      paymentEntity?.id ||
      orderEntity?.id;

    if (eventId && processedRazorpayWebhookEventIds.has(eventId)) {
      res.status(200).json({ ok: true, ignored: true, reason: 'Duplicate event already processed.' });
      return;
    }
    if (eventId) {
      processedRazorpayWebhookEventIds.add(eventId);
    }

    // Only recorded Razorpay order IDs (or recorded payment IDs for refunds) can settle a booking.
    const targetOrderId = paymentEntity?.order_id || orderEntity?.id;
    const matchedBooking = liveBookings.find(b => b.paymentMethod === 'razorpay_online' &&
      (event === 'refund.processed'
        ? Boolean(refundEntity?.payment_id) && b.razorpayPaymentId === refundEntity.payment_id
        : Boolean(targetOrderId) && b.razorpayOrderId === targetOrderId));
    if (matchedBooking && (event === 'payment.captured' || event === 'order.paid')) {
      const actualAmount = paymentEntity?.amount ?? orderEntity?.amount_paid;
      const actualCurrency = paymentEntity?.currency ?? orderEntity?.currency;
      if (actualAmount !== matchedBooking.quoteSnapshot.finalTotalPaise || actualCurrency !== 'INR') {
        res.status(400).json({ ok: false, error: 'Payment amount or currency did not match the booking.' });
        return;
      }
    }
    if (matchedBooking) {
      if (event === 'payment.captured' || event === 'order.paid') {
        matchedBooking.paymentStatus = 'paid';
        matchedBooking.paymentMethod = 'razorpay_online';
        if (paymentEntity?.id) matchedBooking.razorpayPaymentId = paymentEntity.id;
        matchedBooking.updatedAtIso = new Date().toISOString();

        liveBookingEvents.unshift({
          id: `ev_wh_${Date.now()}`,
          bookingId: matchedBooking.id,
          bookingCode: matchedBooking.bookingCode,
          actorUid: 'razorpay_webhook',
          actorRole: 'system',
          actorName: 'Razorpay Webhook',
          fromStatus: matchedBooking.status,
          toStatus: matchedBooking.status,
          eventType: 'webhook_payment_captured',
          note: `Webhook verified payment: ${paymentEntity?.id || 'captured'}.`,
          createdAtIso: new Date().toISOString(),
        });
      } else if (event === 'payment.failed' && !['paid','refunded','partial_refund'].includes(matchedBooking.paymentStatus)) {
        matchedBooking.paymentStatus = 'failed';
        matchedBooking.updatedAtIso = new Date().toISOString();

        liveBookingEvents.unshift({
          id: `ev_wh_fail_${Date.now()}`,
          bookingId: matchedBooking.id,
          bookingCode: matchedBooking.bookingCode,
          actorUid: 'razorpay_webhook',
          actorRole: 'system',
          actorName: 'Razorpay Webhook',
          fromStatus: matchedBooking.status,
          toStatus: matchedBooking.status,
          eventType: 'webhook_payment_failed',
          note: `Payment attempt failed: ${paymentEntity?.error_description || 'Declined'}.`,
          createdAtIso: new Date().toISOString(),
        });
      } else if (event === 'refund.processed') {
        matchedBooking.paymentStatus = refundEntity?.amount === matchedBooking.quoteSnapshot.finalTotalPaise
          ? 'refunded' : 'partial_refund';
        matchedBooking.updatedAtIso = new Date().toISOString();

        liveBookingEvents.unshift({
          id: `ev_wh_rfnd_${Date.now()}`,
          bookingId: matchedBooking.id,
          bookingCode: matchedBooking.bookingCode,
          actorUid: 'razorpay_webhook',
          actorRole: 'system',
          actorName: 'Razorpay Webhook',
          fromStatus: matchedBooking.status,
          toStatus: matchedBooking.status,
          eventType: 'webhook_refund_processed',
          note: 'Refund processed via Razorpay gateway.',
          createdAtIso: new Date().toISOString(),
        });
      }

      syncLiveDatabase();
      void mirrorToFirestore('bookings', matchedBooking.id, matchedBooking);
    }

    res.status(200).json({ ok: true, received: true, event });
  });

  // 4E. Admin Refund Initiator
  app.post('/api/admin/payments/razorpay/refund', async (req, res) => {
    const keys = getLiveRazorpayKeys();
    if (!keys) {
      res.status(503).json({ ok: false, error: PUBLIC_RAZORPAY_DISABLED });
      return;
    }
    const { keyId, keySecret } = keys;
    const { bookingId, amountPaise, reason } = req.body || {};
    const booking = liveBookings.find((b) => b.id === bookingId);

    if (!booking) {
      res.status(404).json({ ok: false, error: 'Booking not found.' });
      return;
    }
    if (booking.paymentStatus !== 'paid') {
      res.status(400).json({ ok: false, error: 'Booking has not been paid online.' });
      return;
    }

    if (!booking.razorpayPaymentId || (amountPaise !== undefined &&
        (!Number.isInteger(amountPaise) || amountPaise < 1 || amountPaise > booking.quoteSnapshot.finalTotalPaise))) {
      res.status(400).json({ ok: false, error: 'Refund amount or recorded payment ID is invalid.' });
      return;
    }
    const priorStatus = booking.status;
    let gatewayRefundStatus = '';
    {
      try {
        const basicAuth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const refundRes = await fetch(
          `https://api.razorpay.com/v1/payments/${booking.razorpayPaymentId}/refund`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${basicAuth}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              amount: amountPaise ? Math.round(amountPaise) : undefined,
              notes: {
                bookingId: booking.id,
                reason: reason || 'Admin cancelled service',
              },
            }),
          }
        );

        if (!refundRes.ok) {
          const errData = await refundRes.json().catch(() => ({}));
          res.status(refundRes.status).json({
            ok: false,
            error: errData?.error?.description || 'Razorpay refund failed.',
          });
          return;
        }
        gatewayRefundStatus = (await refundRes.json()).status;
      } catch (err: any) {
        res.status(500).json({ ok: false, error: err?.message || 'Refund request failed.' });
        return;
      }
    }

    const fullRefund = amountPaise === undefined || amountPaise === booking.quoteSnapshot.finalTotalPaise;
    const processed = gatewayRefundStatus === 'processed';
    booking.paymentStatus = processed ? (fullRefund ? 'refunded' : 'partial_refund') : 'refund_pending';
    if (processed && fullRefund) booking.status = 'refunded';
    booking.updatedAtIso = new Date().toISOString();

    liveBookingEvents.unshift({
      id: `ev_rfnd_${Date.now()}`,
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      actorUid: 'admin',
      actorRole: 'admin',
      actorName: 'Admin Operations',
      fromStatus: priorStatus,
      toStatus: booking.status,
      eventType: 'refund_issued',
      note: `Refund of ${formatPaiseToInr(amountPaise || booking.quoteSnapshot.finalTotalPaise)} requested. Reason: ${reason || 'Service cancelled'}`,
      createdAtIso: new Date().toISOString(),
    });

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);
    res.json({ ok: true, refundIssued: processed, booking });
  });

  app.get('/api/public/cities', (_req, res) => res.json({ cities: publicCities() }));

  // Legacy read-only service-area reference (not used by city-only booking) (Reads live Admin-managed data)
  app.get('/api/public/service-areas', (req, res) => {
    const pin = typeof req.query.pin === 'string' ? req.query.pin.trim() : '';
    if (pin) {
      const result = lookupPinCoverage(pin, publicCities(), publicCoverage());
      res.json({
        ...result,
        isDemoData: false,
      });
      return;
    }

    res.json({
      cities: publicCities(),
      serviceAreas: publicCoverage(),
      cmsSettings: { ...liveCmsSettings, announcementText: publicCityNames() },
      isDemoData: false,
    });
  });

  // 6. Public Catalog with City-resolved starting prices
  app.get('/api/public/catalog', (req, res) => {
    const selection = typeof req.query.cityId === 'string' ? req.query.cityId.trim() : '';
    const pinLookup = selection
      ? lookupCityCoverage(selection, publicCities())
      : null;
    const activeCityId = pinLookup?.serviceable ? pinLookup.city?.id : undefined;

    const publishedCategories = liveCategories.filter(isPublicCategory)
      .filter((c) => c.status === 'published')
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const publishedServices = liveServices.filter(isPublicService)
      .filter((s) => s.status === 'published')
      .map((service) => {
        const primaryVariant =
          service.variants.find((v) => v.active) || service.variants[0];
        let startingPricePaise = primaryVariant.basePricePaise;
        let pricingMode = service.defaultPricingMode;
        let availableInSelectedPin = Boolean(activeCityId);

        if (activeCityId && pinLookup?.serviceable) {
          pricingMode = resolveServicePricingMode(service, activeCityId);
          if (!service.supportedCityIds.includes(activeCityId)) {
            availableInSelectedPin = false;
          } else if (pricingMode === 'vendor_offer') {
            const offers = listEligibleVendorOffers({
              service,
              variantId: primaryVariant.id,
              cityId: activeCityId,
              vendors: publicPartners(),
              priceOverrides: publicPrices(),
            });
            if (offers.length > 0) {
              startingPricePaise = offers[0].amountPaise;
            } else {
              availableInSelectedPin = false;
            }
          } else {
            const resolved = resolveEffectivePricePaise({
              service,
              variantId: primaryVariant.id,
              cityId: activeCityId,
              priceOverrides: publicPrices(),
            });
            if (resolved.bookable && resolved.unitPricePaise !== null) {
              startingPricePaise = resolved.unitPricePaise;
            } else {
              availableInSelectedPin = false;
            }
          }
        }

        return {
          ...service,
          effectiveStartingPricePaise: startingPricePaise,
          effectivePricingMode: pricingMode,
          availableInSelectedPin,
        };
      });

    // Sanitized public vendor profiles for storefront offer comparison & slot availability
    const publicVendors: Vendor[] = publicPartners()
      .filter((v) => v.status === 'active')
      .map((v) => ({
        uid: v.uid,
        vendorCode: v.vendorCode,
        displayName: v.displayName,
        businessName: v.businessName,
        phone: '', // Never expose vendor personal phone on public catalog
        email: undefined,
        supportedCityIds: v.supportedCityIds,
        supportedAreaPins: [],
        supportedServiceIds: v.supportedServiceIds,
        status: v.status,
        isAvailable: v.isAvailable,
        workingHoursStart: v.workingHoursStart,
        workingHoursEnd: v.workingHoursEnd,
        workingDays: v.workingDays,
        slaScore: v.slaScore,
        completionRatePercent: v.completionRatePercent,
        experienceYearsLabel: v.experienceYearsLabel,
        activeAssignedJobs: v.activeAssignedJobs,
        maxActiveJobs: v.maxActiveJobs,
        assignmentPriority: v.assignmentPriority,
        isDemo: v.isDemo,
        updatedAtIso: v.updatedAtIso,
      }));

    res.json({
      categories: publishedCategories,
      services: publishedServices,
      cities: publicCities(),
      serviceAreas: [],
      vendors: publicVendors,
      priceOverrides: publicPrices().filter((po) => po.active),
      coupons: publicCoupons().filter((c) => c.active),
      cmsSettings: { ...liveCmsSettings, announcementText: publicCityNames() },
      cityResolution: pinLookup?.city ? { city: pinLookup.city } : null,
      isDemoData: false,
    });
  });

  // 7. Public Service Detail & Eligible Vendor Offers
  app.get('/api/public/services/:slug', (req, res) => {
    const slug = req.params.slug;
    const selection = typeof req.query.cityId === 'string' ? req.query.cityId.trim() : '';
    const variantIdParam =
      typeof req.query.variantId === 'string' ? req.query.variantId.trim() : '';

    const service = liveServices.filter(isPublicService).find(
      (s) => (s.slug === slug || s.id === slug) && s.status === 'published'
    );

    if (!service) {
      res.status(404).json({ error: 'Service not found or not published.' });
      return;
    }

    const activeVariant =
      service.variants.find((v) => v.id === variantIdParam && v.active) ||
      service.variants.find((v) => v.active)!;

    const pinLookup = selection
      ? lookupCityCoverage(selection, publicCities())
      : null;

    let pricingMode = service.defaultPricingMode;
    let vendorOffers = [] as ReturnType<typeof listEligibleVendorOffers>;
    let cityPriceResolution = null;

    if (pinLookup?.serviceable && pinLookup.city) {
      pricingMode = resolveServicePricingMode(service, pinLookup.city.id);
      if (pricingMode === 'vendor_offer') {
        vendorOffers = listEligibleVendorOffers({
          service,
          variantId: activeVariant.id,
          cityId: pinLookup.city.id,
          vendors: publicPartners(),
          priceOverrides: publicPrices(),
        });
      } else {
        cityPriceResolution = resolveEffectivePricePaise({
          service,
          variantId: activeVariant.id,
          cityId: pinLookup.city.id,
          priceOverrides: publicPrices(),
        });
      }
    }

    res.json({
      service,
      activeVariantId: activeVariant.id,
      cityResolution: pinLookup?.city ? { city: pinLookup.city } : null,
      pricingMode,
      cityPriceResolution,
      vendorOffers,
      isDemoData: false,
    });
  });

  // 8. Authoritative Server-Side Quote Calculation
  app.post('/api/pricing/quote', (req, res) => {
    const body = req.body as Partial<QuoteRequestPayload>;
    if (!body || !body.cityId || !body.serviceId || !body.variantId) {
      res.status(400).json({
        bookable: false,
        reason: 'cityId, serviceId, and variantId are required to calculate an authoritative quote.',
      });
      return;
    }

    const quote = calculateAuthoritativeQuote({
      request: {
        cityId: String(body.cityId),
        serviceId: String(body.serviceId),
        variantId: String(body.variantId),
        addonQuantities: body.addonQuantities || {},
        selectedVendorUid: body.selectedVendorUid ? String(body.selectedVendorUid) : undefined,
        couponCode: body.couponCode ? String(body.couponCode) : undefined,
      },
      cities: publicCities(),
      serviceAreas: [],
      services: liveServices.filter(service => isPublicService(service) && service.status === 'published'),
      vendors: publicPartners(),
      priceOverrides: publicPrices(),
      coupons: publicCoupons(),
      taxRatePercent: liveCmsSettings.defaultTaxRatePercent || 0,
    });

    res.json(quote);
  });

  // 9. Server-Side Coupon Validation
  app.post('/api/coupons/validate', (req, res) => {
    const { couponCode, subtotalPaise, cityId, serviceId } = req.body || {};
    const result = evaluateCouponDiscount({
      couponCode: String(couponCode || ''),
      subtotalPaise: Number(subtotalPaise || 0),
      cityId: String(cityId || ''),
      serviceId: String(serviceId || ''),
      coupons: publicCoupons(),
    });
    res.json(result);
  });

  // 9B. Phase 3 — Real-Time Slot Availability & Conflict Checker
  app.get('/api/bookings/slots', (req, res) => {
    const cityId = typeof req.query.cityId === 'string' ? req.query.cityId.trim() : '';
    const serviceId = typeof req.query.serviceId === 'string' ? req.query.serviceId.trim() : '';
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId.trim() : '';
    const scheduledDate =
      typeof req.query.scheduledDate === 'string'
        ? req.query.scheduledDate.trim()
        : new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const selectedVendorUid =
      typeof req.query.selectedVendorUid === 'string' && req.query.selectedVendorUid.trim()
        ? req.query.selectedVendorUid.trim()
        : undefined;

    const pinLookup = lookupCityCoverage(cityId, publicCities());
    if (!pinLookup.serviceable || !pinLookup.city) {
      res.json({
        serviceable: false,
        scheduledDate,
        slots: [],
        assignmentPolicy: liveCmsSettings.defaultAssignmentPolicy,
        message: pinLookup.message,
      });
      return;
    }

    const service = liveServices.filter(isPublicService).find(
      (s) => (s.id === serviceId || s.slug === serviceId) && s.status === 'published'
    );
    if (!service) {
      res.status(404).json({ error: 'Service not found or not published.' });
      return;
    }

    const chosenVariant =
      service.variants.find((v) => v.id === variantId && v.active) ||
      service.variants.find((v) => v.active) ||
      service.variants[0];

    const slots = evaluateSlotsForDate({
      service,
      variantId: chosenVariant.id,
      cityId: pinLookup.city.id,
      scheduledDate,
      vendors: publicPartners(),
      existingBookings: liveBookings,
      priceOverrides: publicPrices(),
      selectedVendorUid,
    });

    res.json({
      serviceable: true,
      cityId: pinLookup.city.id,
      cityName: pinLookup.city.name,
      scheduledDate,
      assignmentPolicy: liveCmsSettings.defaultAssignmentPolicy,
      slots,
    });
  });

  // 9C. Phase 3 — Authoritative Customer Booking Creation & Vendor Dispatch
  app.post('/api/bookings', customerBookingRateLimiter, (req, res) => {
    if (process.env.ENABLE_ONLINE_BOOKING !== 'true') {
      res.status(503).json({ ok: false, error: 'Online booking is not enabled. Contact TankmanPro to enquire.' });
      return;
    }
    const cityId = typeof req.body?.cityId === 'string' ? req.body.cityId.trim() : '';
    if (!publicCities().some(city => city.id === cityId)) {
      res.status(400).json({ ok: false, error: 'Select an active service city.' }); return;
    }
    if (typeof req.body?.idempotencyKey !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(req.body.idempotencyKey)) {
      res.status(400).json({ ok:false, error:'Start a new checkout before submitting.' }); return;
    }
    const input = { ...(req.body || {}), cityId, pinCode: undefined, customerUid: undefined } as CreateCustomerBookingInput;
    const customer = customerSession(req);
    if (customer && normalizeCustomerPhone(input.customerPhone) === customer.phone) input.customerUid = customer.uid;
    if (input.paymentMethod === 'razorpay_online' && !getLiveRazorpayKeys()) {
      res.status(503).json({ ok: false, error: PUBLIC_RAZORPAY_DISABLED });
      return;
    }

    const result = createCustomerBookingTransaction({
      input,
      cities: publicCities(),
      serviceAreas: publicCoverage(),
      services: liveServices.filter(isPublicService),
      vendors: publicPartners(),
      priceOverrides: publicPrices(),
      coupons: publicCoupons(),
      existingBookings: liveBookings,
      assignmentPolicy: liveCmsSettings.defaultAssignmentPolicy || 'auto_score',
      taxRatePercent: liveCmsSettings.defaultTaxRatePercent || 0,
      allowUnassignedAdminReview: true,
    });

    if (!result.ok || !result.booking) {
      res.status(400).json({
        ok: false,
        errorCode: result.errorCode,
        error: result.error || 'Could not create booking.',
      });
      return;
    }

    if (!result.duplicatePrevented) {
      liveBookings.unshift(result.booking);

      // Update assigned vendor active job counter
      if (result.booking.assignedVendorUid) {
        const assignedVendor = liveVendors.find(
          (v) => v.uid === result.booking!.assignedVendorUid
        );
        if (assignedVendor) {
          assignedVendor.activeAssignedJobs += 1;
          assignedVendor.updatedAtIso = result.booking.createdAtIso;
        }
      }

      // Increment coupon redemption counter if applied
      if (result.booking.priceSnapshot.couponCode) {
        const appliedCoupon = liveCoupons.find(
          (c) =>
            c.code.toUpperCase() ===
            result.booking!.priceSnapshot.couponCode!.toUpperCase()
        );
        if (appliedCoupon) {
          appliedCoupon.currentRedemptions += 1;
        }
      }

      if (result.bookingEvent) {
        liveBookingEvents.unshift(result.bookingEvent);
      }
      if (result.notifications && result.notifications.length > 0) {
        liveNotifications.unshift(...result.notifications);
      }

      syncLiveDatabase();
      void mirrorToFirestore('bookings', result.booking.id, result.booking);
    }

    const bookingEvents = liveBookingEvents.filter(
      (ev) => ev.bookingId === result.booking!.id
    );
    const decision = result.dispatchDecision;
    res.setHeader('Cache-Control', 'no-store');

    res.status(result.duplicatePrevented ? 200 : 201).json({
      ok: true,
      duplicatePrevented: Boolean(result.duplicatePrevented),
      booking: result.booking,
      dispatchDecision: decision ? {
        assignedVendor: decision.assignedVendor ? { vendorCode: decision.assignedVendor.vendorCode } : null,
        customerMessage: decision.customerMessage,
      } : undefined,
      quote: result.quote,
      events: bookingEvents,
      message: result.dispatchDecision?.customerMessage || 'Booking confirmed.',
    });
  });

  // 9D. Phase 3 — Customer Booking Lookup & Live Status Tracker
  app.get('/api/customer/bookings', (_req, res) => {
    res.status(405).json({ error: 'Use the secure lookup form.' });
  });
  app.post('/api/customer/bookings/lookup', customerBookingRateLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const phone = normalizeCustomerPhone(req.body?.phone);
    const code = typeof req.body?.bookingCode === 'string' ? req.body.bookingCode.trim().toUpperCase() : '';
    if (phone.length !== 10 || !code || code.length > 50) {
      res.json({ bookings: [] });
      return;
    }
    // Privileged tracking uses a private customer code, never the dispatch reference.
    // Older references can still show limited status, but no personal details.
    const matched = liveBookings.filter(booking => normalizeCustomerPhone(booking.customerPhone) === phone &&
      (booking.customerAccessCode ? securePasswordMatch(code, booking.customerAccessCode)
        : (booking.bookingCode || booking.bookingNumber).toUpperCase() === code));

    const enriched = matched.map((b) => {
      const assignedVendor = b.assignedVendorUid
        ? liveVendors.find((v) => v.uid === b.assignedVendorUid)
        : null;
      const events = liveBookingEvents.filter((ev) => ev.bookingId === b.id);
      return {
        booking: Boolean(b.customerAccessCode) ? cityBookingView(b) : {
          ...cityBookingView(b), customerName: '', customerPhone: '', customerEmail: undefined, addressLine: 'Contact support for full details',
          landmark: undefined, customerNotes: undefined, customerUid: undefined, servicePaymentReceipt: undefined,
        },
        assignedVendorSummary: assignedVendor
          ? {
              uid: assignedVendor.uid,
              vendorCode: assignedVendor.vendorCode,
              displayName: assignedVendor.displayName,
              businessName: assignedVendor.businessName,
              experienceYearsLabel: assignedVendor.experienceYearsLabel,
            }
          : null,
        events: Boolean(b.customerAccessCode) ? events : [],
      };
    });

    res.json({
      bookings: enriched,
    });
  });

  // 9E. Phase 3 — Customer Booking Cancellation (Before Job Starts)
  app.post('/api/customer/bookings/:id/cancel', customerBookingRateLimiter, (req, res) => {
    const { id } = req.params;
    const { reason, phone, bookingCode } = (req.body || {}) as { reason?: string; phone?: string; bookingCode?: string };
    const code = typeof bookingCode === 'string' ? bookingCode.trim().toUpperCase() : '';
    res.setHeader('Cache-Control', 'no-store');

    const booking = liveBookings.find(
      (b) => b.id === id && privateTrackingCode(code) && securePasswordMatch(code, b.customerAccessCode || '') &&
        normalizeCustomerPhone(b.customerPhone) === normalizeCustomerPhone(phone) &&
        normalizeCustomerPhone(phone).length === 10
    );
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }

    if (
      booking.status === 'in_progress' ||
      booking.status === 'completed' ||
      booking.status === 'cancelled' ||
      booking.status === 'refunded'
    ) {
      res.status(400).json({
        error: `Booking in "${booking.status}" state cannot be cancelled directly. Please contact support.`,
      });
      return;
    }

    const prevStatus = booking.status;
    const prevVendorUid = booking.assignedVendorUid;
    const nowIso = new Date().toISOString();
    const cleanReason =
      (reason || '').trim() || 'Cancelled by customer from My Bookings portal';

    booking.status = 'cancelled';
    booking.subStatus = 'customer_cancelled';
    booking.cancellationReason = cleanReason;
    booking.updatedAtIso = nowIso;

    if (prevVendorUid) {
      const vendor = liveVendors.find((v) => v.uid === prevVendorUid);
      if (vendor && vendor.activeAssignedJobs > 0) {
        vendor.activeAssignedJobs = Math.max(0, vendor.activeAssignedJobs - 1);
      }

      liveNotifications.unshift({
        id: `notif_vnd_cancel_${Date.now()}`,
        recipientRole: 'vendor',
        recipientUid: prevVendorUid,
        title: `Booking Cancelled by Customer: ${booking.bookingCode}`,
        message: `Customer ${booking.customerName} cancelled ${booking.bookingCode} (${booking.scheduledDate} · ${booking.timeWindow}). Reason: ${cleanReason}`,
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        severity: 'warning',
        read: false,
        createdAtIso: nowIso,
      });
    }

    liveNotifications.unshift({
      id: `notif_adm_cancel_${Date.now()}`,
      recipientRole: 'admin',
      title: `Customer Cancelled Booking ${booking.bookingCode}`,
      message: `${booking.customerName} cancelled ${booking.bookingCode} in ${booking.cityName}. Reason: ${cleanReason}`,
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      severity: 'warning',
      read: false,
      createdAtIso: nowIso,
    });

    liveBookingEvents.unshift({
      id: `ev_cust_cancel_${Date.now()}`,
      bookingId: booking.id,
      bookingCode: booking.bookingCode,
      actorUid: booking.customerUid,
      actorRole: 'customer',
      actorName: booking.customerName,
      fromStatus: prevStatus,
      toStatus: 'cancelled',
      eventType: 'customer_cancelled_booking',
      note: `Customer cancelled booking: ${cleanReason}`,
      createdAtIso: nowIso,
    });

    syncLiveDatabase();
    void mirrorToFirestore('bookings', booking.id, booking);
    res.json({
      ok: true,
      booking,
      events: liveBookingEvents.filter((ev) => ev.bookingId === booking.id),
      message: `Booking ${booking.bookingCode} has been cancelled.`,
    });
  });

  // A request is not a booking, quote, vendor assignment, or payment.
  const requestLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 15,
    message: 'Too many requests. Please try again in a minute.' });

  app.get('/api/public/service-request-options', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    const services = new Map(liveServices.filter(s => s.status === 'published' && isPublicService(s))
      .map(({ id, title, variants, addons }) => [id, { id, title,
        packages: variants.filter(v => v.active).map(v => ({ id: v.id, name: v.name })),
        addons: addons.filter(addon => addon.active).map(addon => ({ id: addon.id, name: addon.name })),
      }]));
    res.json({ cities: publicCities().map(({ id, name, state }) => ({ id, name, state })),
      services: [...services.values()].sort((a,b) => a.title.localeCompare(b.title)) });
  });

  app.post('/api/public/service-requests', requestLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const data = req.body || {};
    const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';
    const idempotencyKey = clean(data.idempotencyKey);
    const cityId = clean(data.cityId);
    const serviceId = clean(data.serviceId);
    const customerName = clean(data.customerName);
    const phone = clean(data.phone);
    const details = clean(data.details);
    const preferredDate = clean(data.preferredDate);
    const day = preferredDate ? new Date(preferredDate + 'T00:00:00Z') : null;
    if (!/^[a-f0-9-]{36}$/i.test(idempotencyKey)
        || !/^[6-9]\d{9}$/.test(phone) || customerName.length < 2 || customerName.length > 100
        || details.length > 500 || data.consent !== true
        || (day && (!/^\d{4}-\d{2}-\d{2}$/.test(preferredDate) || !Number.isFinite(day.getTime())
         || day.toISOString().slice(0,10) !== preferredDate || preferredDate < new Date().toISOString().slice(0,10)))) {
      res.status(400).json({ error: 'Enter your name, a valid mobile number, and consent to a callback.' });
      return;
    }
    const prior = serviceRequests.find(request => request.idempotencyKey === idempotencyKey);
    if (prior) {
      if (prior.phone !== phone || prior.cityId !== cityId
        || prior.serviceId !== serviceId || prior.customerName !== customerName
        || (prior.details || '') !== details || (prior.preferredDate || '') !== preferredDate
        || (prior.variantId || '') !== clean(data.variantId)
        || JSON.stringify([...(prior.addonIds || [])].sort()) !== JSON.stringify(Array.isArray(data.addonIds) ? [...new Set(data.addonIds)].sort() : [])) {
        res.status(409).json({ error: 'This request key was already used. Start a new request.' });
        return;
      }
      res.json({ request: requestPublicView(prior), duplicatePrevented: true });
      return;
    }
    const city = publicCities().find(item => item.id === cityId);
    const service = liveServices.find(item => item.id === serviceId && item.status === 'published' && isPublicService(item));
    if (!city || !service) {
      res.status(400).json({ error: 'Select an active city and published service.' });
      return;
    }
    const variantId = clean(data.variantId);
    const addonIds = Array.isArray(data.addonIds) ? [...new Set(data.addonIds)] : [];
    const variant = variantId ? service.variants.find(item => item.id === variantId && item.active) : undefined;
    const addons = service.addons.filter(addon => addon.active && addonIds.includes(addon.id));
    if ((variantId && !variant) || addonIds.length > 20 || addons.length !== addonIds.length) {
      res.status(400).json({ error: 'Choose an available package and add-ons for this service.' });
      return;
    }
    const now = new Date().toISOString();
    const request: ServiceRequest = {
      id: crypto.randomUUID(), trackingCode: `REQ-${crypto.randomBytes(16).toString('hex').toUpperCase()}`,
      idempotencyKey, cityId, cityName: city.name, serviceId, serviceTitle: service.title,
      customerName, phone, details: details || undefined, preferredDate: preferredDate || undefined,
      variantId: variant?.id, packageName: variant?.name, addonIds: addons.map(addon => addon.id),
      addonNames: addons.map(addon => addon.name),
      status: 'pending', createdAtIso: now, updatedAtIso: now,
    };
    serviceRequests.unshift(request);
    try { syncLiveDatabase(); } catch {
      serviceRequests.shift();
      res.status(503).json({ error: 'Request could not be saved. Please try again.' });
      return;
    }
    void mirrorToFirestore('service_requests', request.id, request);
    res.status(201).json({ request: requestPublicView(request), duplicatePrevented: false });
  });

  app.post('/api/public/service-requests/lookup', requestLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const code = typeof req.body?.trackingCode === 'string' ? req.body.trackingCode.trim().toUpperCase() : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const request = /^REQ-[0-9A-F]{32}$/.test(code) && /^[6-9]\d{9}$/.test(phone)
      ? serviceRequests.find(entry => entry.phone === phone && securePasswordMatch(entry.trackingCode, code))
      : undefined;
    if (!request) {
      res.status(404).json({ error: 'No request found for that tracking code and mobile number.' });
      return;
    }
    res.json({ request: requestPublicView(request) });
  });

  // 10. Uncovered PIN Code Opt-In Waitlist
  app.post('/api/public/waitlist', (req, res) => {
    const { pinCode, customerName, phoneOrEmail, requestedServiceSlug, consentGiven } =
      req.body || {};

    if (!isValidIndianPin(String(pinCode || ''))) {
      res.status(400).json({ error: 'Please provide a valid 6-digit Indian PIN code.' });
      return;
    }
    if (!customerName || String(customerName).trim().length < 2) {
      res.status(400).json({ error: 'Please enter your name.' });
      return;
    }
    if (!phoneOrEmail || String(phoneOrEmail).trim().length < 5) {
      res.status(400).json({ error: 'Please provide a valid phone number or email address.' });
      return;
    }
    if (!consentGiven) {
      res.status(400).json({
        error: 'Please check the consent box so we can notify you when coverage opens in your PIN code.',
      });
      return;
    }

    const entry: WaitlistEntry = {
      id: `wl_${Date.now()}`,
      pinCode: String(pinCode).trim(),
      customerName: String(customerName).trim(),
      phoneOrEmail: String(phoneOrEmail).trim(),
      requestedServiceSlug: requestedServiceSlug ? String(requestedServiceSlug) : undefined,
      consentGiven: true,
      createdAtIso: new Date().toISOString(),
    };
    waitlistEntries.push(entry);
    syncLiveDatabase();
    void mirrorToFirestore('waitlist_entries', entry.id, entry);

    res.status(201).json({
      success: true,
      entry,
      message: `Waitlist request recorded for PIN ${entry.pinCode}.`,
    });
  });

  // 11. Customer Support Contact Submission
  app.post('/api/public/contact', (req, res) => {
    const { name, emailOrPhone, pinCode, message } = req.body || {};
    if (!name || String(name).trim().length < 2) {
      res.status(400).json({ error: 'Please enter your full name.' });
      return;
    }
    if (!emailOrPhone || String(emailOrPhone).trim().length < 5) {
      res.status(400).json({ error: 'Please enter a valid email address or 10-digit phone number.' });
      return;
    }
    if (!message || String(message).trim().length < 10) {
      res.status(400).json({ error: 'Please enter a message of at least 10 characters.' });
      return;
    }

    const record = {
      id: `inq_${Date.now()}`,
      name: String(name).trim(),
      emailOrPhone: String(emailOrPhone).trim(),
      pinCode: pinCode ? String(pinCode).trim() : undefined,
      message: String(message).trim(),
      createdAtIso: new Date().toISOString(),
    };
    contactSubmissions.push(record);
    syncLiveDatabase();
    void mirrorToFirestore('contact_submissions', record.id, record);

    res.status(201).json({
      success: true,
      inquiryId: record.id,
      message: 'Your inquiry has been logged.',
    });
  });

  const getHomepageMarkdown = () => `# TankmanPro — Professional Water Tank Cleaning & Home Maintenance Services

> On-demand mechanized water tank cleaning, certified electrician repairs, licensed plumbing, interior/exterior painting, carpentry, and AC service with service enquiries in Delhi, Shahjahanpur, Sitapur, and Bareilly.

## Immediate Contact & Machine Details
- **Helpline / Phone:** +91 96481 75639
- **WhatsApp Direct Booking:** https://wa.me/919648175639
- **Email:** support@tankmanpro.com
- **Operating Hours:** 07:00 – 21:00 IST (All 7 Days)
- **Headquarters:** Shahjahanpur, Uttar Pradesh 242001, India
- **Canonical Website:** https://wheat-wallaby-789247.hostingersite.com

## 12 Core Service Categories & Pricing
1. **Water Tank Cleaning (cat_tank_cleaning):** 4-stage scientific mechanized process (sludge dewatering, high pressure rotary scrubbing, vacuum extraction, UV antibacterial treatment). 500L to 5000L tanks. Starting from ₹499.
2. **Electrician Services (cat_electrician):** 53 bookable variants including switchboards, fans, concealed wiring, MCB distribution, inverter setup. Starting from ₹149.
3. **Plumber & Sanitary Services (cat_plumber):** 18 variants including taps, showers, washbasins, waste pipes, bathroom drainage, grouting. Starting from ₹149.
4. **AC Service & Repair (cat_ac_service):** Split and window AC jet foam cleaning, gas leakage check, cooling diagnostics. Starting from ₹499.
5. **Sofa, Mattress & Carpet Cleaning (cat_sofa_mattress):** Wet vacuum extraction, fabric shampooing, and dust-mite sanitization. Starting from ₹399.
6. **Painter & Wall Care (cat_painter):** Interior accent walls, full flat painting, exterior waterproofing, damp touch-ups. Starting from ₹499.
7. **Carpenter Services (cat_carpenter):** Door locks, modular hinges, furniture assembly, curtain rod and wall drillings. Starting from ₹149.
8. **Kitchen Deep Cleaning (cat_kitchen):** Degreasing chimney filters, refrigerator interior/exterior, stove & sink descaling. Starting from ₹699.
9. **Bathroom & Tile Cleaning (cat_bathroom):** Machine scrubbing, limescale removal, grout brightening, and toilet sanitization. Starting from ₹499.
10. **Fan, Floor & Home Care (cat_fan_appliances):** High-reach ceiling fan cleaning, microfiber floor buffing. Starting from ₹199.
11. **Car & Bike Wash (cat_vehicle_wash):** Doorstep foam wash, exterior wax, interior vacuuming. Starting from ₹199.

## Service enquiries
${publicCityNames()}
Contact TankmanPro to confirm service and partner availability in your city.

## Machine-Readable Resources
- [llms.txt](https://wheat-wallaby-789247.hostingersite.com/llms.txt): Agent discovery document
- [llms-full.txt](https://wheat-wallaby-789247.hostingersite.com/llms-full.txt): Full documentation and pricing tables
- [sitemap.xml](https://wheat-wallaby-789247.hostingersite.com/sitemap.xml): XML Sitemap
- [MCP Server Card](https://wheat-wallaby-789247.hostingersite.com/.well-known/mcp/server-card.json): Model Context Protocol metadata
`;

  const AGENT_LINK_HEADER = [
    '</llms.txt>; rel="alternate"; type="text/plain"',
    '</api/markdown>; rel="alternate"; type="text/markdown"',
    '</sitemap.xml>; rel="sitemap"; type="application/xml"',
    '</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"',
  ].join(', ');

  // Agent Discovery Endpoints
  app.get('/robots.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const robotsPath = path.join(__dirname, 'public', 'robots.txt');
    if (fs.existsSync(robotsPath)) {
      res.sendFile(robotsPath);
    } else {
      res.send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /vendor/\nDisallow: /api/\n\nContent-Signal: search=yes, ai-train=no\nSitemap: https://wheat-wallaby-789247.hostingersite.com/sitemap.xml\n`);
    }
  });

  app.get('/sitemap.xml', (_req, res) => {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    const sitemapPath = path.join(__dirname, 'public', 'sitemap.xml');
    if (fs.existsSync(sitemapPath)) {
      res.sendFile(sitemapPath);
    } else {
      res.status(404).send('<error>Sitemap not found</error>');
    }
  });

  app.get('/llms.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Link', AGENT_LINK_HEADER);
    const llmsPath = path.join(__dirname, 'public', 'llms.txt');
    if (fs.existsSync(llmsPath)) {
      res.sendFile(llmsPath);
    } else {
      res.send(getHomepageMarkdown());
    }
  });

  app.get('/llms-full.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Link', AGENT_LINK_HEADER);
    const llmsFullPath = path.join(__dirname, 'public', 'llms-full.txt');
    if (fs.existsSync(llmsFullPath)) {
      res.sendFile(llmsFullPath);
    } else {
      res.send(getHomepageMarkdown());
    }
  });

  app.get('/.well-known/mcp/server-card.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const cardPath = path.join(__dirname, 'public', '.well-known', 'mcp', 'server-card.json');
    if (fs.existsSync(cardPath)) {
      res.sendFile(cardPath);
    } else {
      res.json({
        $schema: 'https://modelcontextprotocol.io/schemas/server-card.json',
        name: 'tankmanpro-server',
        version: '1.0.0',
        description: 'TankmanPro Home Services MCP Server',
        homepage: 'https://wheat-wallaby-789247.hostingersite.com',
        endpoint: 'https://wheat-wallaby-789247.hostingersite.com/api/mcp',
      });
    }
  });

  app.get('/api/markdown', (_req, res) => {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Link', AGENT_LINK_HEADER);
    res.send(getHomepageMarkdown());
  });

  app.get('/api/mcp', (_req, res) => {
    res.json({
      protocol: 'mcp-json-rpc',
      version: '1.0.0',
      server: 'tankmanpro-server',
      tools: [
        {
          name: 'search_services',
          description: 'Search available home services by keyword or category',
        },
        {
          name: 'check_serviceability',
          description: 'List active cities and check partner availability by city',
        },
        {
          name: 'calculate_quote',
          description: 'Authoritative pricing calculator in paise for service variants',
        },
        {
          name: 'get_contact_info',
          description: 'Customer helpline, WhatsApp, and email contact information',
        },
      ],
    });
  });

  const VALID_CLIENT_ROUTES = new Set([
    '/',
    '',
    '/services',
    '/service-areas',
    '/how-it-works',
    '/booking',
    '/booking-request',
    '/checkout',
    '/about',
    '/contact',
    '/terms',
    '/privacy',
    '/faq',
    '/cancellation-refund-policy',
    '/pricing',
    '/account',
    '/account/addresses',
    '/account/reviews',
    '/orders',
    '/help',
    '/vendor',
    '/vendor/login',
    '/admin',
    '/admin/login',
  ]);

  const isValidClientRoute = (rawPath: string): boolean => {
    const clean = rawPath.split('?')[0].replace(/\/+$/, '') || '/';
    if (VALID_CLIENT_ROUTES.has(clean)) return true;
    if (clean.startsWith('/services/') || clean.startsWith('/category/')) return true;
    if (clean.startsWith('/vendor/') || clean.startsWith('/admin/')) return true;
    if (clean.startsWith('/account/')) return true;
    return false;
  };

  const renderNotFoundHtml = (reqPath: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>404 Not Found — TankmanPro</title>
  <meta name="robots" content="noindex, follow">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 4rem 1rem; color: #1e293b; background: #f8fafc; }
    .card { max-width: 28rem; margin: 0 auto; background: white; padding: 2.5rem 2rem; border-radius: 1rem; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1); }
    h1 { font-size: 2.5rem; font-weight: 800; color: #0f766e; margin: 0 0 0.5rem; }
    h2 { font-size: 1.25rem; font-weight: 600; color: #0f172a; margin: 0 0 1rem; }
    p { color: #64748b; font-size: 0.95rem; margin-bottom: 1.75rem; line-height: 1.5; }
    .btn { display: inline-block; background: #0f766e; color: white; padding: 0.625rem 1.25rem; border-radius: 0.5rem; text-decoration: none; font-weight: 600; font-size: 0.875rem; margin: 0 0.25rem; }
    .btn-secondary { background: white; color: #334155; border: 1px solid #cbd5e1; }
  </style>
</head>
<body>
  <div class="card">
    <h1>404</h1>
    <h2>Page Not Found</h2>
    <p>The URL <code>${reqPath.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code> was not found on TankmanPro. Agents and crawlers treat HTTP 404 as non-existent.</p>
    <a href="/" class="btn">Return to Homepage</a>
    <a href="/services" class="btn btn-secondary">Browse Services</a>
  </div>
</body>
</html>`;

  // Serve static assets in production
  if (process.env.NODE_ENV === 'production') {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));

    app.get('*', (req, res) => {
      // Content Negotiation: check for agent asking for markdown
      const acceptHeader = req.headers.accept || '';
      if (
        acceptHeader.includes('text/markdown') ||
        acceptHeader.includes('text/x-markdown') ||
        req.query.format === 'markdown'
      ) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Link', AGENT_LINK_HEADER);
        res.send(getHomepageMarkdown());
        return;
      }

      // Check if known client route
      if (!isValidClientRoute(req.path)) {
        res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundHtml(req.path));
        return;
      }

      // Valid route -> serve index.html with RFC 8288 Link header
      res.setHeader('Link', AGENT_LINK_HEADER);
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    // Development mode with Vite
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    // Check markdown or 404 before Vite handles fallback
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      const acceptHeader = req.headers.accept || '';
      if (
        acceptHeader.includes('text/markdown') ||
        acceptHeader.includes('text/x-markdown') ||
        req.query.format === 'markdown'
      ) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Link', AGENT_LINK_HEADER);
        res.send(getHomepageMarkdown());
        return;
      }

      // Let vite internal assets pass through
      if (
        req.path.startsWith('/@') ||
        req.path.startsWith('/src/') ||
        req.path.startsWith('/node_modules/') ||
        req.path.startsWith('/public/') ||
        req.path.includes('.')
      ) {
        return next();
      }

      if (!isValidClientRoute(req.path)) {
        res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundHtml(req.path));
        return;
      }

      res.setHeader('Link', AGENT_LINK_HEADER);
      next();
    });

    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TankmanPro server listening on http://localhost:${PORT}`);
  });
}

startServer();
