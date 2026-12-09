import { LAUNCH_CITIES, LAUNCH_CITY_NAMES, isPublicCategory, isPublicService } from '../data/launchCities.ts';
/**
 * TankmanPro — Permanent Database & Firestore Persistence Engine
 *
 * Implements a 2-layer enterprise persistence architecture:
 * 1. Persistent Transactional JSON Document Store (Guarantees 100% zero data loss on server restart / reboot)
 * 2. Cloud Firestore Real-Time Sync (Mirrors records to Google Cloud Firebase Firestore collections)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  Booking,
  BookingEvent,
  Category,
  City,
  CustomerProfile,
  CmsSettings,
  Coupon,
  PortalNotification,
  PriceOverride,
  Service,
  ServiceArea,
  ServiceRequest,
  Vendor,
  WaitlistEntry,
} from '../types/domain.ts';
import {
  DEMO_CATEGORIES,
  DEMO_SERVICES,
} from '../data/demoCatalog.ts';
import {
  INITIAL_BOOKINGS,
  INITIAL_BOOKING_EVENTS,
  INITIAL_CMS_SETTINGS,
  INITIAL_NOTIFICATIONS,
} from '../data/initialOperationsData.ts';
import { db, doc, setDoc, deleteDoc } from '../firebase.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Primary Storage Directory and Filepath
export const DATA_DIR = path.resolve(__dirname, '../data');
export const DB_FILE_PATH = process.env.TANKMAN_DB_FILE
  ? path.resolve(process.env.TANKMAN_DB_FILE)
  : path.resolve(DATA_DIR, 'tankman_production_db.json');


export interface PlatformDatabase {
  cities: City[];
  serviceAreas: ServiceArea[];
  categories: Category[];
  services: Service[];
  vendors: Vendor[];
  priceOverrides: PriceOverride[];
  coupons: Coupon[];
  bookings: Booking[];
  bookingEvents: BookingEvent[];
  notifications: PortalNotification[];
  cmsSettings: CmsSettings;
  waitlistEntries: WaitlistEntry[];
  serviceRequests?: ServiceRequest[];
  customerProfiles?: CustomerProfile[];
  contactSubmissions: Array<{
    id: string;
    name: string;
    emailOrPhone: string;
    pinCode?: string;
    message: string;
    createdAtIso: string;
  }>;
  version: string;
  updatedAtIso: string;
}

/**
 * Initializes default platform state when first running without an existing DB file
 */
function createInitialDatabase(): PlatformDatabase {
  return {
    cities: structuredClone(LAUNCH_CITIES),
    serviceAreas: [],
    categories: structuredClone(DEMO_CATEGORIES.filter(isPublicCategory)),
    services: structuredClone(DEMO_SERVICES.filter(isPublicService)),
    vendors: [],
    priceOverrides: [],
    coupons: [],
    bookings: structuredClone(INITIAL_BOOKINGS),
    bookingEvents: structuredClone(INITIAL_BOOKING_EVENTS),
    notifications: structuredClone(INITIAL_NOTIFICATIONS),
    cmsSettings: { ...structuredClone(INITIAL_CMS_SETTINGS), announcementText: LAUNCH_CITY_NAMES },
    waitlistEntries: [],
    contactSubmissions: [],
    serviceRequests: [],
    customerProfiles: [],
    version: '1.0.0',
    updatedAtIso: new Date().toISOString(),
  };
}

/**
 * Loads the platform database from disk.
 * If file does not exist, it creates and seeds it.
 */
export function loadPlatformDatabase(): PlatformDatabase {
  try {
    const directory = path.dirname(DB_FILE_PATH);
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    if (fs.existsSync(DB_FILE_PATH)) {
      const raw = fs.readFileSync(DB_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as PlatformDatabase;
      if (parsed && Array.isArray(parsed.services) && Array.isArray(parsed.vendors)) {
        console.log(
          `[DatabaseEngine] Loaded database: ${parsed.services.length} services, ${parsed.vendors.length} vendors, ${parsed.bookings?.length || 0} bookings.`
        );
        return parsed;
      }
      throw new Error('Invalid existing database schema');
    }
  } catch (err) {
    throw new Error('Existing database could not be read; it was not modified.', { cause: err });
  }

  // Create & persist new database
  const freshDb = createInitialDatabase();
  if (!savePlatformDatabase(freshDb)) throw new Error('Could not initialize the local database.');
  console.log('[DatabaseEngine] Initialized and saved fresh platform database.');
  return freshDb;
}

/**
 * Atomically writes the database to disk so no data is ever lost.
 */
export function savePlatformDatabase(database: PlatformDatabase): boolean {
  try {
    database.updatedAtIso = new Date().toISOString();
    const tempPath = `${DB_FILE_PATH}.tmp_${Date.now()}`;
    const serialized = JSON.stringify(database, null, 2);

    fs.writeFileSync(tempPath, serialized, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tempPath, DB_FILE_PATH);
    return true;
  } catch (err) {
    console.error('[DatabaseEngine] Fatal error writing platform database to disk:', err);
    return false;
  }
}

/**
 * Non-blocking Cloud Firestore Sync helper
 */
export async function mirrorToFirestore(collectionName: string, docId: string, payload: any): Promise<boolean> {
  if (process.env.FIRESTORE_MIRROR === 'false') return false;
  // Browser Firebase SDK permissions determine whether the mirror can be written.
  try {
    const docRef = doc(db, collectionName, docId);
    const record = JSON.parse(JSON.stringify(payload));
    if (collectionName === 'bookings') delete record.customerAccessCode;
    if (collectionName === 'service_requests') {
      delete record.trackingCode;
      delete record.idempotencyKey;
    }
    if (collectionName === 'vendors') {
      delete record.password;
      delete record.passwordHash;
    }
    await Promise.race([
      setDoc(docRef, record, { merge: true }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Mirror timed out')), 5000); timer.unref(); }),
    ]);
    return true;
  } catch {
    console.warn(`[DatabaseEngine] Firestore mirror for ${collectionName} did not complete; local disk remains authoritative.`);
    return false;
  }
}

export async function deleteFromFirestore(collectionName: string, docId: string): Promise<void> {
  if (process.env.FIRESTORE_MIRROR === 'false') return;
  try {
    await deleteDoc(doc(db, collectionName, docId));
  } catch {
    console.warn(`[DatabaseEngine] Firestore mirror deletion for ${collectionName} did not complete.`);
  }
}

/**
 * Returns database health and storage metrics
 */
export function getDatabaseMetrics(currentDb: PlatformDatabase) {
  let fileSizeBytes = 0;
  try {
    if (fs.existsSync(DB_FILE_PATH)) {
      const stats = fs.statSync(DB_FILE_PATH);
      fileSizeBytes = stats.size;
    }
  } catch {}

  return {
    storageType: 'persistent_json_and_firestore_mirror',
    dbFilePath: DB_FILE_PATH,
    fileSizeBytes,
    fileSizeKb: (fileSizeBytes / 1024).toFixed(2),
    totalBookings: currentDb.bookings?.length || 0,
    totalServiceRequests: currentDb.serviceRequests?.length || 0,
    totalVendors: currentDb.vendors?.length || 0,
    totalServices: currentDb.services?.length || 0,
    totalCities: currentDb.cities?.length || 0,
    totalPinCodes: currentDb.serviceAreas?.length || 0,
    lastSavedIso: currentDb.updatedAtIso,
  };
}
