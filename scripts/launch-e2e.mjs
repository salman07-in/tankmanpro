import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import config from '../firebase-applet-config.json' with { type:'json' };

const temp = await mkdtemp(join(tmpdir(), 'tankman-e2e-'));
const dbfile = join(temp, 'isolated.json');
const mockIdentityPath = join(temp, 'mock-identity.mjs');
await writeFile(mockIdentityPath, `
const upstream = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:lookup?')) {
    throw new Error('External network is disabled in this server fixture');
  }
  const key = JSON.parse(options.body).idToken;
  const user = globalThis.__testUsers.get(key);
  return user ? Response.json({ users:[user] }) : new Response('', {status:401});
};
globalThis.__testUsers = new Map(JSON.parse(process.env.FIREBASE_E2E_MOCK_USERS));
`);
const now = Math.floor(Date.now()/1000);
const syntheticUsers = [
  { localId:'fixture-customer-1', phoneNumber:'+919876500301', validSince:String(now-10) },
  { localId:'fixture-customer-2', phoneNumber:'+919876500302', validSince:String(now-10) },
];
const syntheticTokens = syntheticUsers.map(user=>[
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({ aud:config.projectId, iss:`https://securetoken.google.com/${config.projectId}`,
    sub:user.localId, auth_time:now, exp:now+3600, phone_number:user.phoneNumber,
    firebase:{sign_in_provider:'phone'} })).toString('base64url'),
  'test-only',
].join('.'));

const port = '29338';
const base = `http://127.0.0.1:${port}`;
const pass = 'local-e2e-only-admin-2026';
const adminEmail = 'admin-e2e@example.invalid';
let child;
async function api(path,{ body, token, method, status=200 } = {}) {
  const response = await fetch(base+path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { ...(token ? {Authorization: `Bearer ${token}`}:{}),
      ...(body === undefined ? {} : {'Content-Type':'application/json'}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${path}: ${text.slice(0, 700)}`);
  return text.startsWith('{') ? JSON.parse(text) : text;
}

function envFor(enabled, withProvider = false) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'production', PORT: port, TANKMAN_DB_FILE: dbfile, FIRESTORE_MIRROR: 'false',
    ADMIN_PORTAL_EMAILS: adminEmail, ADMIN_PORTAL_PASSWORD: pass,
    ENABLE_ONLINE_BOOKING: enabled ? 'true' : 'false',
    ENABLE_CUSTOMER_PHONE_OTP: withProvider ? 'true' : 'false',
    ENABLE_ADMIN_REQUEST_SCHEDULING: withProvider ? 'true' : 'false',
    FIREBASE_E2E_MOCK_USERS: JSON.stringify(syntheticTokens.map((token,index)=>[token,syntheticUsers[index]])),
  };
}
async function start(enabled, withProvider = false) {
  child = spawn(process.execPath, ['--import',mockIdentityPath,'server.js'], { env:envFor(enabled, withProvider), stdio:['ignore','ignore','pipe'] });
  let err='';
  child.stderr.on('data',chunk=>err+=chunk);
  for(let n=0; n<50; n++) {
    if(child.exitCode!==null) throw new Error(err);
    try { await api('/api/health'); return; } catch {}
    await setTimeout(100);
  }
  throw new Error('Local server did not become ready: '+err);
}
async function stop() {
  const running = child;
  child = undefined;
  if (running && running.exitCode === null && running.signalCode === null) {
    const exited = once(running,'exit');
    running.kill();
    await exited;
  }
}
async function signInAdmin() {
  const r=await api('/api/admin/session',{body:{email:adminEmail,password:pass}});
  assert.ok(r.token && r.authorized);
  return r.token;
}
const vpass='local-fixture-partner-1-2026';
const vpassextra='local-fixture-partner-2-2026';
const pin='110001';
const serviceId='srv_mechanized_tank_clean';
const variantId='var_tank_500_1000';
const timeWindow='09:00 AM – 11:00 AM';
const date=new Date(Date.now()+3*864e5).toISOString().slice(0,10);
const later=new Date(Date.now()+4*864e5).toISOString().slice(0,10);
const phone='9876500101';
const request = {
  idempotencyKey:randomUUID(), customerName:'Synthetic Launch Test',
  customerPhone:phone, addressLine:'99 Test Street, No Delivery',
  cityId:'city_delhi', serviceId, variantId, scheduledDate:date, timeWindow,
  tankCapacityLitres:'500L', unitCount:1, paymentMethod:'pay_after_service',
};
try {
  await start(true);
  await api('/api/admin/state',{status:401});
  assert.equal((await api('/api/config/status')).customerPhoneOtpEnabled,false);
  await api('/api/customer/session',{body:{},status:503});
  await api('/api/customer/profile',{status:401});
  await api('/api/admin/session',{body:{email:adminEmail,password:'incorrect'},status:401});
  await api('/api/vendor/state',{status:401});
  const admin=await signInAdmin();
  await api('/api/vendor/state',{token:admin,status:401});
  const initial=await api('/api/public/catalog');
  assert.deepEqual(initial.cities.map(c=>c.name),['Delhi','Shahjahanpur','Sitapur','Bareilly']);
  assert.equal(initial.serviceAreas.length,0);
  assert.equal(initial.vendors.length,0);
  assert.equal(initial.coupons.length,0);
  await api('/api/bookings',{body:{...request,cityId:'unknown_city'},status:400});
  assert.equal((await api('/api/payments/config')).mode,'disabled');
  await api('/api/bookings',{body:{...request,paymentMethod:'razorpay_online'},status:503});
  await api('/api/payments/razorpay/webhook',{body:{},status:503});
  await api('/api/admin/payments/razorpay/refund',{body:{},status:401});
  await api('/api/admin/payments/razorpay/refund',{token:admin,body:{},status:503});
  console.log('PASS: unauthenticated roles rejected; clean catalogue; unknown city rejection; prepaid unavailable');

  const vendors=[];
  for(const [number,password] of [[1,vpass],[2,vpassextra]]) {
    const r=await api('/api/admin/vendors',{token:admin,status:201,body:{
      displayName:`Synthetic Vendor ${number}`,phone:`987650020${number}`,email:`vendor${number}@example.invalid`,
      password,status:'active',isAvailable:true,supportedCityIds:['city_delhi'],
      supportedServiceIds:[serviceId],workingDays:['Mon','Tue','Wed','Thu','Fri','Sat','Sun'],maxActiveJobs:5,
    }});
    assert.ok(!Object.hasOwn(r.vendor,'password') && !Object.hasOwn(r.vendor,'passwordHash'));
    vendors.push(r.vendor);
  }
  const logins=[];
  for(const vendor of vendors) {
    const result=await api('/api/vendor/session',{body:{emailOrCode:vendor.email,password:vendor===vendors[0]?vpass:vpassextra}});
    assert.ok(result.authorized);
    logins.push(result.token);
  }
  await api('/api/admin/state',{token:logins[0],status:401});
  assert.equal((await api('/api/public/catalog?cityId=city_delhi')).cityResolution.city.id,'city_delhi');
  assert.equal((await api('/api/public/catalog?cityId=city_delhi')).serviceAreas.length,0);
  assert.equal((await api('/api/config/status')).onlineBookingEnabled,true);
  const slots=await api('/api/bookings/slots?'+new URLSearchParams({cityId:'city_delhi',serviceId,variantId,scheduledDate:date,selectedVendorUid:vendors[0].uid}));
  assert.ok(slots.slots.length && slots.serviceable);
  const quote=await api('/api/pricing/quote',{body:{cityId:'city_delhi',serviceId,variantId,selectedVendorUid:vendors[0].uid}});
  const rival=(await api('/api/admin/vendors',{token:admin,status:201,body:{
    displayName:'Other-city synthetic partner',phone:'9876500998',email:'other-city@example.invalid',
    password:'local-fixture-cross-city-2026', status:'active',isAvailable:true,
    supportedCityIds:['city_bareilly'],supportedServiceIds:[serviceId],
  }})).vendor;
  const badQuote=await api('/api/pricing/quote',{body:{cityId:'city_delhi',serviceId,variantId,selectedVendorUid:rival.uid}});
  assert.equal(badQuote.bookable,false);
  const wrongSlots=await api('/api/bookings/slots?'+new URLSearchParams({cityId:'city_delhi',serviceId,variantId,scheduledDate:date,selectedVendorUid:rival.uid}));
  assert.ok(wrongSlots.slots.every(slot=>!slot.available));
  await api('/api/pricing/quote',{body:{pinCode:pin,serviceId,variantId},status:400});
  assert.equal(quote.bookable,true);
  assert.ok(quote.finalTotalPaise>0);
  console.log('PASS: admin setup, partner sign-in, role isolation, coverage, slots and server quote');

  const bookingResult=await api('/api/bookings',{body:{...request,selectedVendorUid:vendors[0].uid},status:201});
  const booking=bookingResult.booking;
  assert.ok(booking.id && booking.bookingCode && booking.customerAccessCode);
  assert.equal(booking.cityId,'city_delhi');
  assert.equal(Object.hasOwn(booking,'pinCode'),false);
  assert.equal(booking.paymentMethod,'pay_after_service');
  assert.equal(JSON.stringify(bookingResult.dispatchDecision).includes('passwordHash'),false);
  assert.equal(booking.priceSnapshot.finalTotalPaise,quote.finalTotalPaise);
  const unchanged=await api('/api/bookings',{body:{...request,selectedVendorUid:vendors[0].uid}});
  assert.ok(unchanged.duplicatePrevented && unchanged.booking.id===booking.id);
  if(booking.status==='pending_admin_assignment') {
    await api(`/api/admin/bookings/${booking.id}/assign`,{body:{vendorUid:vendors[0].uid},token:admin});
  }
  const assignedIndex=booking.assignedVendorUid === vendors[1].uid ? 1 : 0;
  await api(`/api/admin/bookings/${booking.id}/assign`,{token:admin,body:{vendorUid:rival.uid},status:400});
  const state=await api('/api/vendor/state',{token:logins[assignedIndex]});
  assert.equal(Object.hasOwn(state.vendor,'supportedAreaPins'),false);
  const item=state.bookings.find(b=>b.id===booking.id);
  assert.ok(item && item.piiRevealed===false && item.customerPhone!==phone && !item.customerAccessCode && !item.customerUid);
  assert.equal(state.bookingEvents?.some(e => e.bookingId === booking.id),false);
  assert.equal((await api('/api/vendor/state',{token:logins[1-assignedIndex]})).bookings.some(b=>b.id===booking.id),false);
  for(const status of ['vendor_accepted','in_progress','completed']) {
    const result=await api(`/api/vendor/bookings/${booking.id}/transition`,{body:{targetStatus:status,executionNote:'Synthetic test completed.'},token:logins[assignedIndex]});
    assert.equal(result.booking.status,status);
  }
  const completedState=await api('/api/admin/state',{token:admin});
  const completed=completedState.bookings.find(b=>b.id===booking.id);
  assert.equal(completed.paymentStatus,'pay_after_service');
  await api(`/api/admin/bookings/${completed.id}/status`,{token:admin,body:{paymentStatus:'paid'},status:400});
  await api(`/api/admin/bookings/${completed.id}/record-payment`,{token:admin,body:{method:'cash',confirmedCollected:true,amountPaise:1},status:400});
  const receiptRecord=(await api(`/api/admin/bookings/${completed.id}/record-payment`,{token:admin,
    body:{method:'cash',confirmedCollected:true,amountPaise:quote.finalTotalPaise}})).booking;
  assert.equal(receiptRecord.paymentStatus,'paid');
  assert.equal(receiptRecord.servicePaymentReceipt.amountPaise,quote.finalTotalPaise);
  assert.ok(receiptRecord.servicePaymentReceipt.reference.startsWith('RCPT-'));
  const duplicateReceipt=await api(`/api/admin/bookings/${completed.id}/record-payment`,{token:admin,body:{}});
  assert.equal(duplicateReceipt.booking.servicePaymentReceipt.reference,receiptRecord.servicePaymentReceipt.reference);
  console.log('PASS: pay-after-service checkout, idempotency, restricted vendor visibility and job completion');

  const next=(await api('/api/bookings',{body:{...request,idempotencyKey:randomUUID(),scheduledDate:later,selectedVendorUid:vendors[0].uid},status:201})).booking;
  await api('/api/customer/bookings',{status:405});
  assert.equal((await api('/api/customer/bookings/lookup',{body:{phone}})).bookings.length,0);
  assert.equal((await api('/api/customer/bookings/lookup',{body:{phone,bookingCode:next.customerAccessCode || next.bookingCode}})).bookings[0]?.booking?.id,next.id);
  await api(`/api/customer/bookings/${next.id}/cancel`,{body:{phone,bookingCode:next.customerAccessCode || next.bookingCode,reason:'Local E2E cancellation'}});
  await api('/api/public/contact',{body:{name:'Synthetic Customer',emailOrPhone:'contact@example.invalid',message:'Test form delivery, isolated only.'},status:201});
  await api('/api/public/waitlist',{body:{pinCode:'243001',customerName:'Synthetic Customer',phoneOrEmail:'waitlist@example.invalid',consentGiven:true},status:201});
  const before=await api('/api/admin/database/status',{token:admin});
  assert.equal(before.metrics.totalBookings,2);
  await api('/api/admin/database/backup',{token:admin});
  const mirror=await api('/api/admin/database/sync',{token:admin,body:{}});
  assert.equal(mirror.mirrorSucceeded,false);
  assert.match(mirror.message,/did not complete/);
  await stop();
  await start(false,true);
  const adminAfter=await signInAdmin();
  await api('/api/admin/state',{token:admin,status:401});
  const persisted=await api('/api/admin/state',{token:adminAfter});
  assert.equal(persisted.bookings.find(b=>b.id===booking.id).status,'completed');
  assert.equal(persisted.bookings.find(b=>b.id===next.id).status,'cancelled');
  assert.equal(persisted.waitlistEntries.length,1);
  assert.equal(persisted.contactSubmissions.length,1);
  await api('/api/bookings',{body:request,status:503});
  await api('/api/customer/session',{body:{firebaseIdToken:'invalid'},status:401});
  const accounts=await Promise.all(syntheticTokens.map(firebaseIdToken=>api('/api/customer/session',{body:{firebaseIdToken}})));
  const saved=(await api('/api/customer/profile/addresses',{token:accounts[0].token,status:201,body:{
    label:'Fixture home', cityId:'city_delhi', addressLine:'42 Local Test Street',
  }})).addresses[0];
  assert.ok(saved.id);
  assert.equal(Object.hasOwn(saved,'pinCode'),false);
  assert.equal((await api('/api/customer/profile',{token:accounts[1].token})).addresses.length,0);
  await api(`/api/customer/profile/addresses/${saved.id}`,{token:accounts[1].token,method:'DELETE',status:404});
  await api('/api/customer/profile/addresses',{token:accounts[1].token,body:{...saved,label:'Wrong owner'},status:404});
  assert.equal((await api('/api/customer/profile',{token:accounts[0].token})).addresses.length,1);
  await api('/api/customer/session/logout',{token:accounts[1].token,body:{}});
  await api('/api/customer/profile',{token:accounts[1].token,status:401});
  console.log('PASS: phone OTP provider verification with isolated fake provider, per-owner private addresses and logout');
  const form = await api('/booking-request');
  assert.match(form,/assets\/index-/);
  const initialOptions = await api('/api/public/service-request-options');
  assert.deepEqual(initialOptions.cities.map(c=>c.name), ['Delhi','Shahjahanpur','Sitapur','Bareilly']);
  const excludedByOldConfirmedScope = initialOptions.services.find(s=>s.id===serviceId);
  assert.ok(excludedByOldConfirmedScope);
  const forms = initialOptions.cities.map((city,index) => ({
    idempotencyKey:randomUUID(), cityId:city.id, serviceId:excludedByOldConfirmedScope.id,
    customerName:'Synthetic Request',
    phone:'9876500102', consent:true, variantId,
  }));
  const receipts=[];
  for (const body of forms) {
    const result=await api('/api/public/service-requests',{body,status:201});
    assert.equal(result.request.status,'pending');
    assert.equal(Object.hasOwn(result.request,'phone'),false);
    assert.equal(Object.hasOwn(result.request,'price'),false);
    assert.equal(Object.hasOwn(result.request,'pinCode'),false);
    receipts.push(result.request);
  }
  const replay=await api('/api/public/service-requests',{body:forms[0]});
  assert.equal(replay.request.trackingCode,receipts[0].trackingCode);
  assert.equal(replay.duplicatePrevented,true);
  await api('/api/public/service-requests',{body:{...forms[0],customerName:'Changed'},status:409});
  await api('/api/public/service-requests',{body:{...forms[0],idempotencyKey:randomUUID(),cityId:'city_kanpur'},status:400});
  const privateStatus={trackingCode:receipts[0].trackingCode,phone:forms[0].phone};
  await api('/api/public/service-requests/lookup',{body:{...privateStatus,phone:'9876500103'},status:404});
  const e2eState=await api('/api/admin/state',{token:adminAfter});
  assert.equal(e2eState.bookings.length,2);
  assert.equal(e2eState.serviceRequests.length,4);
  const adminRequest=e2eState.serviceRequests.find(r=>r.cityId===forms[0].cityId);
  assert.equal(adminRequest.phone,forms[0].phone);
  assert.equal(Object.hasOwn(adminRequest,'trackingCode'),false);
  await api(`/api/admin/service-requests/${adminRequest.id}/status`,{body:{status:'contacted'},status:401});
  await api(`/api/admin/service-requests/${adminRequest.id}/status`,{body:{status:'contacted'},token:adminAfter});
  assert.equal((await api('/api/public/service-requests/lookup',{body:privateStatus})).request.status,'contacted');
  const newCity=(await api('/api/admin/cities',{body:{name:'Synthetic Fifth City',state:'Synthetic state'},token:adminAfter,status:201})).city;
  const newService=(await api('/api/admin/services',{body:{title:'Synthetic New Service',categoryId:'cat_water_tank',shortDescription:'Temporary test only',basePricePaise:34900},token:adminAfter,status:201})).service;
  const expanded=await api('/api/public/service-request-options');
  assert.ok(expanded.cities.some(c=>c.id===newCity.id));
  assert.ok(expanded.services.some(s=>s.id===newService.id));
  await api('/api/public/service-requests',{body:{...forms[0],idempotencyKey:randomUUID(),cityId:newCity.id,serviceId:newService.id,variantId:newService.variants[0].id},status:201});
  assert.ok((await api('/api/public/cities')).cities.some(city=>city.id===newCity.id));
  await api('/api/admin/cities',{body:{...newCity,active:false},token:adminAfter});
  assert.ok(!(await api('/api/public/service-request-options')).cities.some(c=>c.id===newCity.id));
  assert.ok(!(await api('/api/public/cities')).cities.some(city=>city.id===newCity.id));
  await api(`/api/admin/cities/${newCity.id}`,{token:adminAfter,method:'DELETE',status:409});
  const schedule={vendorUid:vendors[0].uid,variantId,addressLine:'30 Isolated Booking Road',
    scheduledDate:new Date(Date.now()+7*864e5).toISOString().slice(0,10),timeWindow,
    approvedAmountPaise:quote.finalTotalPaise,customerApproved:true,unitCount:1,tankCapacityLitres:'500 litres'};
  await api(`/api/admin/service-requests/${adminRequest.id}/schedule`,{token:adminAfter,body:{...schedule,vendorUid:rival.uid},status:409});
  await api(`/api/admin/service-requests/${adminRequest.id}/schedule`,{token:adminAfter,body:{...schedule,approvedAmountPaise:1},status:409});
  const scheduled=await api(`/api/admin/service-requests/${adminRequest.id}/schedule`,{token:adminAfter,body:schedule,status:201});
  assert.equal(scheduled.request.status,'scheduled');
  const privateAfterScheduling=(await api('/api/public/service-requests/lookup',{body:privateStatus})).request;
  assert.match(privateAfterScheduling.appointmentLookupCode,/^TRACK-/);
  assert.equal(Object.hasOwn(scheduled.request,'appointmentLookupCode'),false);
  const scheduledAgain=await api(`/api/admin/service-requests/${adminRequest.id}/schedule`,{token:adminAfter,body:schedule});
  assert.equal(scheduledAgain.bookingNumber,scheduled.bookingNumber);
  await stop(); await start(false,true);
  assert.equal((await api('/api/public/service-requests/lookup',{body:privateStatus})).request.status,'scheduled');
  const finalAdmin=await signInAdmin();
  const persistedFinal=await api('/api/admin/state',{token:finalAdmin});
  assert.equal(persistedFinal.serviceRequests.length,5);
  assert.equal(persistedFinal.bookings.find(b=>b.id===booking.id).servicePaymentReceipt.reference,receiptRecord.servicePaymentReceipt.reference);
  assert.equal(persistedFinal.bookings.filter(b=>b.bookingNumber===scheduled.bookingNumber).length,1);
  const returning=await api('/api/customer/session',{body:{firebaseIdToken:syntheticTokens[0]}});
  assert.equal((await api('/api/customer/profile',{token:returning.token})).addresses[0].id,saved.id);
  await api(`/api/customer/profile/addresses/${saved.id}`,{token:returning.token,method:'DELETE'});
  assert.equal((await api('/api/customer/profile',{token:returning.token})).addresses.length,0);
  console.log('PASS: exact-price staff scheduling, fresh appointment tracking, recorded receipt and saved addresses durable after restart');
  console.log('PASS: all four cities accept unconfirmed requests; private lookup, idempotency, admin transitions, city/service creation and deactivation, and persistence after restart');

  console.log('PASS: customer tracking and cancellation, contact/waitlist and local database durability after restart');
  await stop();
  // Preserve historical records; their assigned partner still sees the job via city-only UI without its old postal field.
  const previous=JSON.parse(await readFile(dbfile,'utf8'));
  const legacy={...previous.bookings.find(b=>b.id===booking.id),id:'local-legacy-city-booking',pinCode:pin};
  legacy.quoteSnapshot={...legacy.quoteSnapshot,pinCode:pin};
  previous.bookings.push(legacy);
  await writeFile(dbfile,JSON.stringify(previous));
  await start(false,true);
  const legacyVendor=await api('/api/vendor/session',{body:{emailOrCode:vendors[assignedIndex].email,password:assignedIndex===0?vpass:vpassextra}});
  const vendorLegacy=(await api('/api/vendor/state',{token:legacyVendor.token})).bookings.find(b=>b.id===legacy.id);
  assert.ok(vendorLegacy);
  assert.equal(Object.hasOwn(vendorLegacy,'pinCode'),false);
  assert.equal(Object.hasOwn(vendorLegacy.quoteSnapshot,'pinCode'),false);
  assert.equal(JSON.parse(await readFile(dbfile,'utf8')).bookings.find(b=>b.id===legacy.id).pinCode,pin);
  await stop();
  console.log('PASS: preserved historical postal data, but vendor and new city booking flows do not expose it');
  const damaged='{"bookings":';
  await writeFile(dbfile,damaged);
  const bad=spawn(process.execPath,['server.js'],{env:envFor(false),stdio:'ignore'});
  const [exitCode]=await once(bad,'exit');
  assert.notEqual(exitCode,0);
  assert.equal(await readFile(dbfile,'utf8'),damaged);
  console.log('PASS: corrupt database protected from being silently overwritten');
} finally {
  await stop();
  await rm(temp,{recursive:true,force:true});
}
