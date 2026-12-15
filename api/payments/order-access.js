'use strict';

// Who may receive a paid download link again for an order that already exists.
//
// /api/verify-paystack is safe to call many times for one payment reference
// (the shop retries it after a payment). Before this change, every repeat
// call returned the paid download link to ANYONE who knew the reference, and
// references end up in receipts, screenshots and support chats. Now a repeat
// call only gets the link when the caller shows that the order is theirs:
//   * a Firebase sign-in (Authorization: Bearer <ID token>) for the account
//     that placed the order, or for its verified email address; or
//   * the email address the order was placed with, within RETRY_WINDOW_MS of
//     the payment (the shop's automatic retries straight after paying, which
//     also covers guests who are not signed in).
// Anyone else still gets { ok: true } (the payment IS confirmed) but no link.
// Signed-in buyers can always get their files later from Order History
// (/api/order-delivery checks the account itself).

const RETRY_WINDOW_MS = 30 * 60 * 1000;

function lower(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function toMillis(v) {
  if (!v) return NaN;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  return Date.parse(String(v));
}

// When the order was paid, in ms (Paystack's paid_at, else the write time).
function paidAtMs(order) {
  const paid = toMillis(order && order.paidAt);
  if (Number.isFinite(paid)) return paid;
  return toMillis(order && order.timestamp);
}

// decoded: a verified Firebase ID token, or null.
function canReceiveDelivery({ order, decoded = null, bodyEmail = '', nowMs = Date.now() } = {}) {
  if (!order || typeof order !== 'object') return false;
  if (decoded && typeof decoded === 'object') {
    if (order.uid && decoded.uid === order.uid) return true;
    if (decoded.email_verified === true && lower(order.email) && lower(decoded.email) === lower(order.email)) return true;
  }
  const email = lower(bodyEmail);
  if (email && email === lower(order.email)) {
    const at = paidAtMs(order);
    if (Number.isFinite(at) && nowMs - at >= -5 * 60 * 1000 && nowMs - at <= RETRY_WINDOW_MS) return true;
  }
  return false;
}

// Reads an optional "Authorization: Bearer <Firebase ID token>". Returns the
// decoded token, or null when there is none or it does not verify. Never throws.
async function optionalCaller(req, getAuth) {
  const header = String((req && req.headers && req.headers.authorization) || '');
  const m = /^Bearer\s+([A-Za-z0-9._-]{20,4096})$/.exec(header.trim());
  if (!m) return null;
  try {
    return await getAuth().verifyIdToken(m[1]);
  } catch (e) {
    return null;
  }
}

module.exports = { canReceiveDelivery, optionalCaller, paidAtMs, RETRY_WINDOW_MS };
