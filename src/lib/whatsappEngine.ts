/**
 * TankmanPro — WhatsApp 1-Click Direct Dispatch & Formatting Engine
 *
 * Generates direct wa.me links with pre-filled, professional Hinglish & English templates.
 * Zero-cost, zero-API dependency, works instantly on mobile and web WhatsApp.
 */

import type { Booking, Vendor } from '../types/domain.ts';
import { formatPaiseToInr } from './pricingEngine.ts';

/**
 * Sanitizes an Indian phone number into a clean international format for wa.me URL
 * Examples:
 *   "9794200100" -> "919794200100"
 *   "+91 97942 00100" -> "919794200100"
 *   "09794200100" -> "919794200100"
 */
export function cleanIndianPhone(phone: string | undefined | null): string {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';

  if (digits.length === 10) {
    return `91${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits;
  }
  return digits;
}

/**
 * Generates a direct WhatsApp click-to-chat URL
 */
export function buildWhatsAppLink(phone: string, text: string): string {
  const cleanPhone = cleanIndianPhone(phone);
  const encoded = encodeURIComponent(text);
  if (!cleanPhone) {
    return `https://wa.me/?text=${encoded}`;
  }
  return `https://wa.me/${cleanPhone}?text=${encoded}`;
}

/**
 * Resolves the portal tracking URL for inclusion in WhatsApp messages
 */
function resolveTrackingUrl(origin?: string): string {
  const base = origin || (typeof window !== 'undefined' ? window.location.origin : 'https://tankmanpro.com');
  return `${base}/account/bookings`;
}

/**
 * Resolves partner portal URL for vendor messages
 */
function resolveVendorPortalUrl(origin?: string): string {
  const base = origin || (typeof window !== 'undefined' ? window.location.origin : 'https://tankmanpro.com');
  return `${base}/vendor`;
}

// ============================================================================
// 1. CUSTOMER NOTIFICATION TEMPLATES (PROFESSIONAL ENGLISH)
// ============================================================================

/**
 * Template: Booking Confirmed (Send to Customer)
 */
export function buildCustomerBookingConfirmedWhatsApp(booking: Booking, origin?: string): string {
  const bookingConfirmed = ['vendor_accepted','in_progress','completed'].includes(booking.status);
  const title = bookingConfirmed ? 'Appointment update' : 'Booking received';
  const payment = booking.servicePaymentReceipt && booking.paymentStatus === 'paid' ? 'Payment receipt available'
    : booking.paymentStatus === 'paid' && booking.paymentMethod === 'razorpay_online' ? 'Online payment recorded'
    : booking.paymentMethod === 'pay_after_service' ? 'Pay after service' : 'Payment not yet recorded';
  return `TankmanPro | ${title}

Hi ${booking.customerName}, here is an update for ${booking.serviceTitle} (${booking.variantName}).
Booking reference: ${booking.bookingNumber}
Status: ${booking.status.replace(/_/g, ' ')}
${bookingConfirmed ? 'Scheduled' : 'Requested'}: ${booking.preferredDate}, ${booking.preferredSlot}
Total on record: ${formatPaiseToInr(booking.quoteSnapshot?.finalTotalPaise || 0)}
Payment: ${payment}
${bookingConfirmed ? '' : 'Please wait for the team to confirm the appointment.\n'}Track using the private code from your booking confirmation: ${resolveTrackingUrl(origin)}`;
}

/**
 * Template: Technician Assigned (Send to Customer)
 */
export function buildCustomerTechnicianAssignedWhatsApp(
  booking: Booking,
  vendor: { displayName: string; phone: string; vendorCode?: string },
  origin?: string
): string {
  const trackingUrl = resolveTrackingUrl(origin);

  return `👨‍🔧 *TANKMANPRO — TECHNICIAN ASSIGNED* 👨‍🔧

Dear *${booking.customerName}*,

A verified specialist crew has been assigned to your booking *#${booking.bookingNumber}*:

👤 *Lead Technician:* ${vendor.displayName} ${vendor.vendorCode ? `(${vendor.vendorCode})` : ''}
📞 *Direct Contact:* ${vendor.phone}
🛠 *Service Package:* ${booking.serviceTitle}
📅 *Scheduled Date:* ${booking.preferredDate} (${booking.preferredSlot})
📍 *Location:* ${booking.addressLine}, ${booking.cityName}

Our crew will reach your premises with high-pressure cleaning machinery and safety gear.
📲 *Live Tracker:* ${trackingUrl}

Helpline: +91 96481 75639
*TankmanPro Operations* 🛡`;
}

/**
 * Template: Job Completed & 7-Day Guarantee (Send to Customer)
 */
export function buildCustomerJobCompletedWhatsApp(booking: Booking, origin?: string): string {
  if (booking.status !== 'completed') return buildCustomerBookingConfirmedWhatsApp(booking, origin);
  const receipt = booking.paymentStatus === 'paid' && booking.servicePaymentReceipt
    ? 'Your recorded-payment receipt is available under My Bookings.' : 'No pay-after-service receipt is available until the payment is recorded.';
  return `TankmanPro | Service completed

Hi ${booking.customerName}, your ${booking.serviceTitle} booking ${booking.bookingNumber} is marked completed.
${receipt}
Use your private tracking code under My Bookings: ${resolveTrackingUrl(origin)}`;
}

// ============================================================================
// 2. VENDOR / TECHNICIAN DISPATCH TEMPLATES
// ============================================================================

/**
 * Template: New Job Dispatch Alert (Send from Admin to Vendor)
 */
export function buildVendorDispatchWhatsApp(
  booking: Booking,
  vendor: { displayName: string; vendorCode?: string },
  origin?: string
): string {
  const portalUrl = resolveVendorPortalUrl(origin);
  const totalAmount = formatPaiseToInr(booking.quoteSnapshot?.finalTotalPaise || 0);

  return `🚨 *TANKMANPRO PARTNER — NEW JOB DISPATCH* 🚨

Namaste *${vendor.displayName}* ${vendor.vendorCode ? `(${vendor.vendorCode})` : ''},
Aapke Partner account par naya job assign kiya gaya hai:

📋 *Booking Number:* ${booking.bookingNumber}
🛠 *Service:* ${booking.serviceTitle} (${booking.variantName})
📍 *Area PIN:* PIN ${booking.pinCode} · ${booking.cityName}
📅 *Date & Slot:* ${booking.preferredDate} (${booking.preferredSlot})
Customer contact and address are available in the Partner Portal after accepting the job.
💰 *Order Value:* ${totalAmount} (${booking.paymentStatus === 'paid' ? 'PREPAID' : 'COLLECT COD'})

Kripya Partner Portal me login karke booking turant ACCEPT karein:
${portalUrl}

Operations Desk: +91 96481 75639`;
}

/**
 * Template: Technician En-Route Alert (Send from Vendor to Customer)
 */
export function buildVendorToCustomerEnRouteWhatsApp(
  booking: Booking,
  vendor: { displayName: string; phone: string }
): string {
  return `🚗 *TANKMANPRO — TECHNICIAN EN ROUTE* 🚗

Dear *${booking.customerName}*,

This is *${vendor.displayName}*, your lead technician from TankmanPro. I am currently en route to your service location for booking *#${booking.bookingNumber}*.

🛠 *Service Package:* ${booking.serviceTitle}
⏰ *Scheduled Slot:* ${booking.preferredSlot}
📞 *Direct Mobile:* ${vendor.phone}

Please ensure water and standard power point access are available at the site. See you shortly!

Best regards,
*TankmanPro Field Operations*`;
}

/**
 * Template: Technician Arrived at Customer Location
 */
export function buildVendorToCustomerArrivedWhatsApp(
  booking: Booking,
  vendor: { displayName: string; phone: string }
): string {
  return `📍 *TANKMANPRO — TECHNICIAN ARRIVED* 📍

Dear *${booking.customerName}*,

I have arrived at your service location (*${vendor.displayName}* · ${vendor.phone}) for booking *#${booking.bookingNumber}*.

Kindly open the door or contact me directly so we can begin the mechanized setup.

Thank you!`;
}
