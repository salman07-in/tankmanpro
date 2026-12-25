# Deploy the booking-request release

This branch contains source only. Its checked-in server.js and dist directory are
not the new release. Do not deploy by copying the old generated files.

In Hostinger, use the existing Node.js app and preserve its persistent data directory
and environment. Confirm the build runs `npm ci` and `npm run build`, then uses the
new server.js with `npm start` and `NODE_ENV=production`. Do not replace the database
or change the existing production credentials. Keep `ENABLE_ONLINE_BOOKING` disabled
until partner availability, cities, approved rates, and production persistence are verified.

The build produces the server and client bundles privately on the hosting service;
do not upload the bundled server to a public repository. Firestore rules are unchanged
by this release. Durable JSON is the source of truth for these requests; optional
Firebase mirroring is best-effort and not part of the launch acceptance check.

Local verification:
- `npm run lint && npm test && npm run build && node scripts/launch-e2e.mjs`
- The E2E script disables cloud writes and uses synthetic data in a disposable local DB.

After deployment:
- Open /booking-request; check the active city and published service menus.
- Open /admin/requests with existing verified admin sign-in.
- Confirm /api/config/status still reports onlineBookingEnabled=false.
- Verify intended test requests are visible to an authorized administrator, then
  separately confirm actual availability/prices over the normal operational workflow.

## Phase 1 additions

1. **Phone OTP (off by default).** In the existing Firebase project, enable the
   Phone provider and the approved SMS regions, verify billing/quota requirements,
   and authorize the real staging and live domains. Use Firebase's fictional/test
   phone numbers on staging, then test the reCAPTCHA and SMS journey before setting
   ENABLE_CUSTOMER_PHONE_OTP=true on production. The server validates the ID token
   through Identity Platform before issuing a short customer session. No Google or
   Firebase configuration changes are made by this branch.
2. **Saved locations.** Customers own their saved-address records. A saved city can prefill a request; full street details are only applied at actual checkout
   after the customer selects an address. These records are stored in the private
   authoritative database, not public catalogue or Firebase mirrors. Verify
   the database volume, backup/restore, retention and access practices before
   collecting production addresses.
3. **Requests and prices.** Customers choose actual published packages and available
   add-ons. Prices are shown only when the existing quote engine has a verified
   price for the selected city and package. Otherwise the request can proceed
   without promising a price or collecting money.
4. **Staff scheduling (off by default).** After the customer approves the exact
   price and appointment, a staff member can convert a contacted request only
   if an eligible partner has capacity in the selected active city and requested slot.
   Enable ENABLE_ADMIN_REQUEST_SCHEDULING=true only after an authorized admin and
   real partners, assigned cities, tariffs and the production database are verified.
   This does not enable customer instant checkout (ENABLE_ONLINE_BOOKING stays off).
5. **Pay after service.** Job completion does not mark the payment as received.
   An admin explicitly records the full amount and actual payment method after
   receiving it. A customer can download an itemized payment receipt under My
   Bookings after verification. It is neither a GST tax invoice nor an online
   payment. Do not call it a tax invoice without the business tax setup and
   invoice compliance review.
6. **WhatsApp.** Drafts open in WhatsApp for a staff member/customer to review and
   send. This release does not send automated messages. Automatic confirmations
   would require a verified WhatsApp Business number, API access, approved
   template/opt-in handling, and delivery monitoring.

The isolated Phase 1 end-to-end test intercepts the Identity Platform endpoint with
a local fake provider, disables all server outbound network calls, and exercises
two customer accounts, independent address access, logout, booking and receipt
persistence, and staff scheduling. This does not verify real Firebase SMS delivery,
browser reCAPTCHA or any production provider/identity configuration.


### City-only release compatibility

New customers and staff select an active city; the partner must be active and authorized
for both the city and the requested service, with a valid rate and available slot.
No postal code is requested for a new service request, saved address, quote, checkout or job.
Historical postal fields remain on disk and are not shown in the revised job panels.
Pausing a city stops new requests; delete is blocked where saved or historical records exist.
The isolated E2E suite covers conversion with no postal coverage configured, cross-city
assignment rejection, and a legacy booking remaining available to the original assigned partner.
