const { confirmBooking, alertOwner } = require('../lib/core');

// Paystack calls this after every successful payment (Dashboard -> Settings -> API Keys & Webhooks).
// We do not trust the request itself: confirmBooking() asks Paystack directly whether the reference was paid.
// Rules: a payment that succeeded must never end in silence. If we cannot confirm it yet we answer "retry" so Paystack calls again,
// and if there is no matching booking, or it is in a state we cannot confirm, the owners are emailed straight away.
module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (b.event === 'charge.success' && b.data && /^PA-[A-F0-9]{16}$/.test(b.data.reference || '')) {
      const ref = b.data.reference, r = await confirmBooking(ref);
      if (r.status === 'not_found') {
        await alertOwner(`PAYMENT RECEIVED BUT NO BOOKING ${ref}`, `Paystack reports a successful payment for ${ref} (N${Number(b.data.amount || 0) / 100}) but there is no booking with that reference. Please check Paystack and contact the guest.`);
      } else if (r.status === 'review' && !r.alerted) {
        await alertOwner(`PAYMENT RECEIVED, BOOKING NOT CONFIRMED ${ref}`, `Paystack reports a successful payment for ${ref}, but the booking is marked "${r.booking && r.booking.status}" so it was not confirmed. Guest: ${(r.booking && r.booking.guest_name) || 'unknown'}. Please check it in Supabase and contact the guest.`);
      } else if (r.status !== 'confirmed' && r.status !== 'review') {
        // Paystack's own check does not show "success" yet (bank transfers can settle a little late). Ask Paystack to try again.
        console.error('webhook: not confirmable yet', ref, r.status);
        res.statusCode = 500; return res.end('retry');
      }
    }
    res.statusCode = 200; res.end('ok');
  } catch (e) {
    console.error('webhook', e.message);
    res.statusCode = 500; res.end('retry'); // Paystack will try again
  }
};
