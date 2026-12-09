import { getCustomerSession } from './CustomerAccountPanel.tsx';
import { formatPaiseToInr } from '../lib/pricingEngine.ts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { QuoteBreakdown, ServiceRequest } from '../types/domain.ts';

type Options = {
  cities: Array<{ id: string; name: string; state: string }>;
  services: Array<{ id: string; title: string; packages: { id: string; name: string }[]; addons: { id: string; name: string }[] }>;
};
type Receipt = Pick<ServiceRequest, 'trackingCode' | 'cityName' | 'serviceTitle' | 'pinCode' | 'preferredDate' | 'status' | 'packageName' | 'addonNames'> & { appointmentLookupCode?: string };
const field = 'w-full border border-slate-300 rounded-lg px-3 py-2 mt-1 bg-white';
const button = 'px-5 py-2.5 rounded-lg font-semibold bg-teal-700 hover:bg-teal-800 text-white disabled:bg-slate-300';
const statuses = { pending: 'Pending review', contacted: 'Team contacted you', scheduled: 'Appointment scheduled', closed: 'Request closed', cancelled: 'Request cancelled' };

export function ServiceRequestForm({ defaultServiceId, defaultPin = '' }: { defaultServiceId?: string; defaultPin?: string }) {
  const params = new URLSearchParams(window.location.search);
  const [options, setOptions] = useState<Options | null>(null);
  const [optionsError, setOptionsError] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'submit' | 'track' | null>(null);
  const [serviceId, setServiceId] = useState(params.get('service') || defaultServiceId || '');
  const [variantId, setVariantId] = useState('');
  const [addonIds, setAddonIds] = useState<string[]>([]);
  const [quote, setQuote] = useState<QuoteBreakdown | null>(null);
  const [quoteMessage, setQuoteMessage] = useState('');
  const [checkingQuote, setCheckingQuote] = useState(false);
  const service = options?.services.find(item => item.id === serviceId);
  const form = useRef<HTMLFormElement>(null);
  const quoteVersion = useRef(0);
  const invalidateQuote = () => { quoteVersion.current++; setQuote(null); setQuoteMessage(''); };
  const [trackingCode, setTrackingCode] = useState('');
  const [trackingPhone, setTrackingPhone] = useState('');
  const submitted = useRef<{ key: string; payload: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/public/service-request-options', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Options unavailable');
      const value = await response.json();
      if (!Array.isArray(value.cities) || !Array.isArray(value.services)) throw new Error('Options unavailable');
      setOptions(value);
    }).catch(() => {
      if (!controller.signal.aborted) setOptionsError('Could not load the cities and services. Reload the page to try again.');
    });
    return () => controller.abort();
  }, []);

  async function send(path: string, body: object) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const data = await response.json();
    if (!response.ok || !data.request) throw new Error(data.error || 'Could not save your request. Please try again.');
    return data.request as Receipt;
  }

  async function handleRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    const body = { cityId: String(values.get('cityId') || ''), serviceId: String(values.get('serviceId') || ''),
      pinCode: String(values.get('pinCode') || '').trim(), customerName: String(values.get('customerName') || '').trim(),
      phone: String(values.get('phone') || '').trim(), preferredDate: String(values.get('preferredDate') || ''),
      details: String(values.get('details') || '').trim(), consent: values.get('consent') === 'on', variantId, addonIds };
    const payload = JSON.stringify(body);
    if (!submitted.current || submitted.current.payload !== payload) submitted.current = { key: crypto.randomUUID(), payload };
    setPending('submit');
    setError('');
    try {
      const result = await send('/api/public/service-requests', { ...body, idempotencyKey: submitted.current.key });
      setReceipt(result);
      setTrackingCode(result.trackingCode);
      setTrackingPhone(body.phone);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your request. Please try again.');
    } finally {
      setPending(null);
    }
  }

  async function checkSelectedPrice() {
    if (!form.current || checkingQuote) return;
    const values = new FormData(form.current);
    const cityId = String(values.get('cityId') || '');
    const pinCode = String(values.get('pinCode') || '');
    if (!cityId || !/^[1-9]\d{5}$/.test(pinCode) || !serviceId || !variantId) {
      setQuoteMessage('Choose a city, PIN, service and package first.');
      return;
    }
    setCheckingQuote(true); setQuote(null); setQuoteMessage('');
    const version = ++quoteVersion.current;
    try {
      const response = await fetch('/api/pricing/quote', { method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ pinCode, serviceId, variantId, addonQuantities:Object.fromEntries(addonIds.map(id=>[id,1])) }),
        signal: AbortSignal.timeout(10000) });
      const data = await response.json() as QuoteBreakdown;
      if (version !== quoteVersion.current) return;
      if (response.ok && data.bookable && data.cityId === cityId && Number.isSafeInteger(data.finalTotalPaise)) setQuote(data);
      else setQuoteMessage('No verified price is available online for this selection. Send your request and our team will confirm the price first.');
    } catch {
      if (version === quoteVersion.current) setQuoteMessage('Pricing could not be checked right now. You can still send a request.');
    } finally { setCheckingQuote(false); }
  }

  async function handleTrack(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending('track');
    setError('');
    try {
      setReceipt(await send('/api/public/service-requests/lookup', { trackingCode, phone: trackingPhone }));
    } catch (err) {
      setReceipt(null);
      setError(err instanceof Error ? err.message : 'Could not find your request.');
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="max-w-[1080px] mx-auto p-4 sm:p-8 space-y-6">
      <div className="space-y-2">
        <h1 className="text-3xl font-extrabold text-slate-950">Request a home service</h1>
        <p className="text-slate-700 text-sm">Choose your city, PIN and service. Our team will verify the PIN and confirm availability and the price before booking. No payment is taken here.</p>
      </div>
      {error && <p role="alert" className="p-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-900 text-sm">{error}</p>}
      {receipt && <div role="status" className="p-4 rounded-lg border border-teal-200 bg-teal-50 text-slate-900 space-y-1">
        <strong>{statuses[receipt.status]}</strong>
        <div>{receipt.serviceTitle} · {receipt.cityName} · PIN {receipt.pinCode}</div>
        <div className="text-sm">Keep this private tracking code: <code className="break-all">{receipt.trackingCode}</code></div>
        {receipt.appointmentLookupCode && <p>Use the private appointment tracking code <code className="break-all">{receipt.appointmentLookupCode}</code> on <a href="/account/bookings" className="underline">My Bookings</a>.</p>}
        {receipt.status === 'pending' && <div className="text-sm">This is a request, not a confirmed appointment.</div>}
      </div>}
      <div className="grid lg:grid-cols-[2fr_1fr] gap-5 items-start">
        {options && options.cities.length && options.services.length ? (
          <form ref={form} onSubmit={handleRequest} className="rounded-xl border border-slate-200 p-5 grid sm:grid-cols-2 gap-4 text-sm">
            <label>City <select name="cityId" required defaultValue={params.get('city') || ''} onChange={invalidateQuote} className={field}>
              <option value="">Select a city</option>
              {options.cities.map(city => <option key={city.id} value={city.id}>{city.name}, {city.state}</option>)}
            </select></label>
            <label>PIN code <input name="pinCode" required pattern="[1-9][0-9]{5}" inputMode="numeric" maxLength={6} defaultValue={params.get('pin') || defaultPin} onChange={invalidateQuote} autoComplete="postal-code" className={field} /></label>
            <label className="sm:col-span-2">Service <select name="serviceId" required value={serviceId} onChange={event => {
              setServiceId(event.target.value); setVariantId(''); setAddonIds([]); invalidateQuote();
            }} className={field}>
              <option value="">Select a service</option>
              {options.services.map(service => <option key={service.id} value={service.id}>{service.title}</option>)}
            </select></label>
            {!!service?.packages.length && <label className="sm:col-span-2">Package (optional)
              <select className={field} value={variantId} onChange={event=>{setVariantId(event.target.value);invalidateQuote();}}>
                <option value="">Discuss package with TankmanPro</option>
                {service.packages.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>}
            {!!service?.addons.length && <fieldset className="sm:col-span-2 space-y-1">
              <legend>Optional add-ons</legend>
              {service.addons.map(item=><label className="flex gap-2" key={item.id}>
                <input type="checkbox" checked={addonIds.includes(item.id)} onChange={event=>{
                  setAddonIds(previous=>event.target.checked?[...previous,item.id]:previous.filter(id=>id!==item.id));invalidateQuote();
                }}/>{item.name}</label>)}
            </fieldset>}
            {variantId && <div className="sm:col-span-2 space-y-1">
              <button type="button" className="underline font-semibold text-teal-700" disabled={checkingQuote} onClick={checkSelectedPrice}>
                {checkingQuote ? 'Checking price…' : 'Check itemized price'}</button>
              {quoteMessage && <p role="status">{quoteMessage}</p>}
              {quote && <div role="status" className="p-3 bg-teal-50 rounded-lg">
                <p>{quote.variantName}: {formatPaiseToInr(quote.baseServicePaise)}</p>
                {quote.addons.map(item=><p key={item.addonId}>{item.name} × {item.quantity}: {formatPaiseToInr(item.lineTotalPaise)}</p>)}
                {quote.taxPaise > 0 && <p>Tax: {formatPaiseToInr(quote.taxPaise)}</p>}
                <strong>Total estimate: {formatPaiseToInr(quote.finalTotalPaise)}</strong>
                <p>Price estimate only. No payment is collected; the team will confirm the appointment and total.</p>
              </div>}
            </div>}
            <label>Your name <input name="customerName" required minLength={2} maxLength={100} autoComplete="name" className={field} /></label>
            <label>10-digit mobile number <input name="phone" required defaultValue={getCustomerSession()?.phone || ''} type="tel" pattern="[6-9][0-9]{9}" maxLength={10} inputMode="tel" autoComplete="tel-national" className={field} /></label>
            <label>Preferred date (optional) <input name="preferredDate" type="date" min={new Date().toISOString().slice(0,10)} className={field} /></label>
            <label className="sm:col-span-2">Service details (optional)
              <textarea name="details" rows={3} maxLength={500} className={field} placeholder="Share the size or type of work. Please do not include payment details." />
            </label>
            <label className="sm:col-span-2 flex gap-2 items-start">
              <input className="mt-1" type="checkbox" name="consent" required />
              <span>I agree to be contacted about this request. <a href="/privacy" className="underline">Privacy policy</a></span>
            </label>
            <div className="sm:col-span-2">
              <button className={button} disabled={Boolean(pending)} type="submit">
                {pending === 'submit' ? 'Sending request…' : 'Send booking request'}
              </button>
            </div>
          </form>
        ) : <p className="text-sm p-5 border rounded-xl">{optionsError || (options ? 'No cities or services are accepting requests right now.' : 'Loading cities and services…')}</p>}
        <form onSubmit={handleTrack} className="rounded-xl border border-slate-200 p-5 space-y-4 text-sm">
          <h2 className="text-lg font-bold">Track a request</h2>
          <label className="block">Private tracking code
            <input className={field} required value={trackingCode} onChange={e => setTrackingCode(e.target.value)} maxLength={36} />
          </label>
          <label className="block">Mobile number used on the request
            <input className={field} required type="tel" pattern="[6-9][0-9]{9}" value={trackingPhone} onChange={e => setTrackingPhone(e.target.value)} maxLength={10} />
          </label>
          <button className={button} disabled={Boolean(pending)} type="submit">{pending === 'track' ? 'Checking…' : 'Check status'}</button>
        </form>
      </div>
    </section>
  );
}
