import type { Booking } from '../types/domain.ts';

export function serviceReceiptHtml(booking: Booking) {
  const paid = booking.servicePaymentReceipt;
  if (!paid || booking.status !== 'completed' || booking.paymentStatus !== 'paid' || booking.paymentMethod !== 'pay_after_service') return null;
  const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
  }[ch]!));
  const inr = (paise: number) => new Intl.NumberFormat('en-IN', { style:'currency', currency:'INR' }).format(paise/100);
  const quote = booking.priceSnapshot || booking.quoteSnapshot;
  const rows = [
    [`${booking.serviceTitle} · ${booking.variantName}`, inr(quote.baseServicePaise)],
    ...booking.addons.map(addon => [`${addon.name} × ${addon.quantity}`, inr(addon.lineTotalPaise)]),
    ...(quote.discountPaise ? [['Discount',`−${inr(quote.discountPaise)}`]] : []),
    ...(quote.taxPaise ? [['Tax in booking price',inr(quote.taxPaise)]] : []),
  ].map(([name, amount])=>`<tr><td>${escape(name)}</td><td>${escape(amount)}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>TankmanPro payment receipt</title><body>
    <main><h1>TankmanPro payment receipt</h1><p>Not a GST tax invoice.</p>
    <p>Receipt: ${escape(paid.reference)}<br>Booking: ${escape(booking.bookingCode || booking.bookingNumber)}
    <br>Recorded on: ${escape(new Date(paid.receivedAtIso).toLocaleString('en-IN', {timeZone:'Asia/Kolkata'}))} IST
    <br>Customer: ${escape(booking.customerName)}<br>Payment method: ${escape(paid.method.toUpperCase())}</p>
    <table><thead><tr><th>Item</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table>
    <h2>Amount received: ${escape(inr(paid.amountPaise))}</h2></main></body></html>`;
}
export function downloadServiceReceipt(booking: Booking) {
  const html = serviceReceiptHtml(booking);
  if (!html || !booking.servicePaymentReceipt) return;
  const url = URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = `tankmanpro-${booking.servicePaymentReceipt.reference}.html`;
  link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
