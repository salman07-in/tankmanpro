# Deploy the booking-request release

This branch contains source only. Its checked-in server.js and dist directory are
not the new release. Do not deploy by copying the old generated files.

In Hostinger, use the existing Node.js app and preserve its persistent data directory
and environment. Confirm the build runs `npm ci` and `npm run build`, then uses the
new server.js with `npm start` and `NODE_ENV=production`. Do not replace the database
or change the existing production credentials. Keep `ENABLE_ONLINE_BOOKING` disabled
until partner availability, PINs, approved rates, and production persistence are verified.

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
