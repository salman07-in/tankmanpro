import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { initializeApp, getApps } from 'firebase/app';
import { getAuth, RecaptchaVerifier, signInWithPhoneNumber, signOut, setPersistence, inMemoryPersistence,
  type ConfirmationResult } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import type { CustomerAddress, City } from '../types/domain.ts';

const SESSION_KEY = 'tankman_customer_otp_session';
type Session = { token: string; phone: string };
export function getCustomerSession(): Session | null {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}

export async function customerApi(path: string, options: RequestInit = {}) {
  const session = getCustomerSession();
  const response = await fetch(path, { ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(session ? { Authorization: `Bearer ${session.token}` } : {}), ...options.headers }, signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (response.status === 401) sessionStorage.removeItem(SESSION_KEY);
  if (!response.ok) throw new Error(data.error || 'Could not complete this request.');
  return data;
}

const field = 'block mt-1 w-full border border-slate-300 px-3 py-2 rounded-lg bg-white';
const btn = 'px-4 py-2 bg-teal-700 hover:bg-teal-800 text-white font-semibold rounded-lg disabled:opacity-50';
const blank = { id:'', label:'', cityId:'', pinCode:'', addressLine:'', landmark:'' };
function getPhoneAuth() {
  const app = getApps().find(item => item.name === 'tankman-customer') || initializeApp(firebaseConfig, 'tankman-customer');
  return getAuth(app);
}
export function CustomerAccountPanel({ cities, onSignedIn }: { cities: City[]; onSignedIn?: () => void }) {
  const [otpEnabled, setOtpEnabled] = useState<boolean|null>(null);
  const [session, setSession] = useState(getCustomerSession);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [address, setAddress] = useState(blank);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [consent, setConsent] = useState(false);
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const verifier = useRef<RecaptchaVerifier | null>(null);
  const captchaContainer = useId().replace(/:/g, '');
  useEffect(() => {
    let active = true;
    fetch('/api/config/status').then(r => r.json()).then(data => {
      if (active) setOtpEnabled(data.customerPhoneOtpEnabled === true);
    }).catch(() => { if (active) setOtpEnabled(false); });
    if (getCustomerSession()) customerApi('/api/customer/profile').then(data => {
      if (active) setAddresses(data.addresses);
    }).catch(err => {
      if (active) { setError(err.message); setSession(getCustomerSession()); }
    });
    return () => { active = false; verifier.current?.clear(); };
  }, []);

  async function sendCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!otpEnabled || !consent || !/^[6-9]\d{9}$/.test(phone) || busy) return;
    setBusy(true); setError('');
    try {
      const auth = getPhoneAuth();
      await setPersistence(auth, inMemoryPersistence);
      verifier.current?.clear();
      verifier.current = new RecaptchaVerifier(auth, captchaContainer, { size: 'normal' });
      setConfirmation(await signInWithPhoneNumber(auth, `+91${phone}`, verifier.current));
    } catch {
      verifier.current?.clear(); verifier.current = null;
      setError('Could not send a code. Verify the number and try again later.');
    } finally { setBusy(false); }
  }

  async function verifyCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirmation || !/^\d{6}$/.test(code) || busy) return;
    setBusy(true); setError('');
    try {
      const credential = await confirmation.confirm(code);
      const result = await customerApi('/api/customer/session', { method:'POST',
        body:JSON.stringify({ firebaseIdToken:await credential.user.getIdToken() }) });
      await signOut(getPhoneAuth());
      const nextSession = { token:result.token, phone:result.phone };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
      setSession(nextSession);
      setConfirmation(null); setCode('');
      const data = await customerApi('/api/customer/profile'); setAddresses(data.addresses);
      onSignedIn?.();
    } catch {
      setError('The code is not valid or has expired. Try again or request a new code.');
    } finally { setBusy(false); }
  }

  async function saveAddress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const data = await customerApi('/api/customer/profile/addresses', { method:'POST', body:JSON.stringify(address) });
      setAddresses(data.addresses); setAddress(blank);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Address not saved.'); setSession(getCustomerSession());
    } finally { setBusy(false); }
  }

  async function removeAddress(id: string) {
    setBusy(true); setError('');
    try {
      const data = await customerApi(`/api/customer/profile/addresses/${encodeURIComponent(id)}`, { method:'DELETE' });
      setAddresses(data.addresses);
      if (address.id === id) setAddress(blank);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Address not removed.'); setSession(getCustomerSession());
    } finally { setBusy(false); }
  }

  async function logout() {
    try { await customerApi('/api/customer/session/logout', { method:'POST', body:'{}' }); } catch {}
    sessionStorage.removeItem(SESSION_KEY);
    setSession(null); setAddresses([]); setAddress(blank); setConfirmation(null); setError('');
  }

  return <section className="max-w-3xl mx-auto p-5 sm:p-8 space-y-4 text-sm">
    <h1 className="text-3xl font-extrabold">Customer sign-in and saved locations</h1>
    {error && <p role="alert" className="bg-rose-50 border rounded-lg p-3 text-rose-900">{error}</p>}
    {otpEnabled === null ? <p>Checking phone sign-in…</p> : !otpEnabled ? (
      <p>Phone sign-in is unavailable. You can still <a href="/booking-request" className="underline">request a service as a guest</a>.</p>
    ) : !session ? (
      <div className="space-y-3 border rounded-xl p-5 bg-white">
        {!confirmation ? <form className="space-y-3" onSubmit={sendCode}>
          <label>Indian mobile number (+91)<input className={field} type="tel" pattern="[6-9][0-9]{9}" maxLength={10}
            autoComplete="tel-national" required value={phone} onChange={e=>setPhone(e.target.value)} /></label>
          <label className="flex gap-2 items-start"><input className="mt-1" type="checkbox" required checked={consent} onChange={e=>setConsent(e.target.checked)} />
            <span>I agree to have this number processed by Google Firebase to send and verify a sign-in SMS.</span></label>
          <div id={captchaContainer} />
          <button className={btn} type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send sign-in code'}</button>
        </form> : <form className="space-y-3" onSubmit={verifyCode}>
          <p>Enter the six-digit code sent to the number ending in {phone.slice(-4)}.</p>
          <label>Verification code<input className={field} required value={code} onChange={e=>setCode(e.target.value)}
            inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} /></label>
          <div className="flex gap-3 items-center">
            <button className={btn} type="submit" disabled={busy}>{busy ? 'Verifying…' : 'Verify and sign in'}</button>
            <button type="button" className="underline" disabled={busy} onClick={()=>{verifier.current?.clear(); verifier.current=null; setConfirmation(null); setCode(''); setError('');}}>Change number or resend</button>
          </div>
        </form>}
      </div>
    ) : (
      <div className="space-y-5">
        <div className="flex justify-between gap-3"><p>Signed in with mobile ending {session.phone.slice(-4)}</p>
          <button type="button" className="underline" onClick={logout}>Sign out</button></div>
        <div className="grid sm:grid-cols-2 gap-3">
          {addresses.map(item => <article className="p-4 border rounded-xl" key={item.id}>
            <strong>{item.label}</strong>
            <p>{item.addressLine} · {cities.find(city=>city.id===item.cityId)?.name || 'Previous city'} · PIN {item.pinCode}</p>
            <div className="flex gap-3 pt-2">
              <a className="underline" href={`/booking-request?city=${encodeURIComponent(item.cityId)}&pin=${encodeURIComponent(item.pinCode)}`}>Use city and PIN</a>
              <button type="button" className="underline" disabled={busy} onClick={()=>setAddress({...item,landmark:item.landmark||''})}>Edit</button>
              <button type="button" className="underline" disabled={busy} onClick={()=>removeAddress(item.id)}>Delete</button>
            </div>
          </article>)}
        </div>
        <form className="grid sm:grid-cols-2 gap-3 bg-white p-5 border rounded-xl" onSubmit={saveAddress}>
          <h2 className="font-bold text-lg sm:col-span-2">{address.id ? 'Edit saved address' : 'Save an address'}</h2>
          <label>Label<input className={field} required maxLength={40} value={address.label} onChange={e=>setAddress({...address,label:e.target.value})} placeholder="Home or work" /></label>
          <label>City<select className={field} required value={address.cityId} onChange={e=>setAddress({...address,cityId:e.target.value})}>
            <option value="">Choose a city</option>{cities.map(city=><option key={city.id} value={city.id}>{city.name}</option>)}</select></label>
          <label>PIN<input className={field} required type="text" inputMode="numeric" pattern="[1-9][0-9]{5}" maxLength={6}
            value={address.pinCode} onChange={e=>setAddress({...address,pinCode:e.target.value})} /></label>
          <label>Landmark (optional)<input className={field} maxLength={100} value={address.landmark} onChange={e=>setAddress({...address,landmark:e.target.value})} /></label>
          <label className="sm:col-span-2">Address<input className={field} required minLength={5} maxLength={240} autoComplete="street-address"
            value={address.addressLine} onChange={e=>setAddress({...address,addressLine:e.target.value})} /></label>
          <div><button className={btn} type="submit" disabled={busy}>Save address</button></div>
        </form>
      </div>
    )}
  </section>;
}
