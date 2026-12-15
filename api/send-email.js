// Generic Brevo transactional-email sender for LEXDEN NOVA.
//
// WHY THIS EXISTS: Brevo's send API requires BREVO_API_KEY on every call.
// That key must never reach the browser — a key visible in client JS can
// be copied out of dev tools in seconds and used to send mail as you from
// anywhere. So this one small serverless endpoint is the only thing that
// ever talks to Brevo; the client (index.html) and the other serverless
// functions (verify-paystack.js) just POST here with a template key + the
// dynamic values, exactly the same "server holds the secret" pattern
// verify-paystack.js already uses for the Paystack secret key.
//
// SETUP (Vercel → this project → Settings → Environment Variables):
//   BREVO_API_KEY              your Brevo transactional API key (starts "xkeysib-")
//   BREVO_SENDER_EMAIL         a sender verified in Brevo, e.g. no-reply@yourdomain
//   BREVO_SENDER_NAME          optional, defaults to "LEXDEN NOVA"
//   BREVO_TPL_WELCOME          numeric Brevo template ID for 01-welcome.html
//   BREVO_TPL_VERIFY           numeric Brevo template ID for 02-email-verification.html
//                              (now sent by send-otp.js with a {{ params.code }} —
//                              a 6-digit sign-up code, not a link)
//   BREVO_TPL_RESET            numeric Brevo template ID for 03-password-reset.html
//   BREVO_TPL_CONTACT          numeric Brevo template ID for 04-contact-confirmation.html
//   BREVO_TPL_ORDER            numeric Brevo template ID for 05-order-confirmation.html
//   BREVO_TPL_ORDER_UPDATE     numeric Brevo template ID for 06-order-update.html
//   BREVO_TPL_SECURITY         numeric Brevo template ID for 07-security-alert.html
//   BREVO_TPL_ADMIN            numeric Brevo template ID for 08-admin-notification.html
//   BREVO_TPL_NEWSLETTER       numeric Brevo template ID for 09-newsletter-confirmation.html
//                              (sent by the client right after a successful newsletter signup)
// You get each numeric ID after uploading that template's HTML into Brevo
// (Campaigns/Templates → Transactional → Create a template → HTML editor →
// paste the file's contents → Save & activate). Putting the IDs in env
// vars — not hardcoded here — means re-creating a template in Brevo never
// needs a code change or redeploy, just an env var update.

// UPDATE (email-reliability system — see /api/email-shared.js): this
// route used to hold a single 15s-timeout fetch to Brevo directly. That
// gave *some* bound on hanging, but 15s is still an eternity for a
// customer waiting on "code sent" or "payment verified", and a genuine
// Brevo failure meant the email was just gone. This is now a thin
// wrapper around email-shared.js's sendEmailGuaranteed(): every attempt
// is capped at 4s (EMAIL_TIMEOUT_MS), a failed attempt gets one immediate
// retry (still well inside a 5s total budget), and if BOTH fail the
// payload is queued to Firestore `emailQueue` for automatic background
// retry via /api/process-email-queue.js — so nothing is lost, and this
// endpoint never again ties up a caller for more than ~8s worst case.
const { sendEmailGuaranteed } = require("./email-shared");

const ALLOWED_ORIGINS = [
  "https://lexdendigital.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

const TEMPLATE_ENV_KEY = {
  welcome: "BREVO_TPL_WELCOME",
  verify: "BREVO_TPL_VERIFY",
  reset: "BREVO_TPL_RESET",
  contact: "BREVO_TPL_CONTACT",
  order: "BREVO_TPL_ORDER",
  order_update: "BREVO_TPL_ORDER_UPDATE",
  security: "BREVO_TPL_SECURITY",
  admin: "BREVO_TPL_ADMIN",
  newsletter: "BREVO_TPL_NEWSLETTER",
};

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

// ---- Who may send what (security fix NOVA 2.0, audit finding #7) ----
// This endpoint used to send ANY template to ANY address with caller-written
// params, which made it a branded phishing relay. Now:
//   * reset / verify / order / order_update are server-only (other routes send
//     them directly through email-shared.js) and are refused here;
//   * welcome / security go only to the signed-in caller's own verified email;
//   * contact / newsletter go to the address typed by a guest, but carry only
//     server-built, allow-listed params (no free text is echoed back);
//   * admin always goes to the configured admin inbox, never to the caller;
//   * every recipient gets at most PER_RECIPIENT_MAX mails per window.
const CLIENT_POLICY = {
  welcome:    { auth: 'self',  params: [] },
  security:   { auth: 'self',  params: ['event_type', 'device', 'browser', 'location', 'event_time'] },
  contact:    { auth: 'guest', params: ['ticket_id', 'received_at', 'topic'] },
  newsletter: { auth: 'guest', params: [] },
  admin:      { auth: 'admin-inbox', params: ['event_type', 'reference_id', 'user_email', 'event_time', 'priority', 'details'] },
};
const CONTACT_TOPICS = ['General', 'Order issue', 'Bug report', 'Partnership', 'Other'];
const PER_RECIPIENT_MAX = 3;
const PER_RECIPIENT_WINDOW_MS = 60 * 60 * 1000;
const recipientLog = new Map();
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i;

function adminInbox() {
  return (process.env.ADMIN_NOTIFY_EMAIL || process.env.ADMIN_EMAILS || 'lexdendigital@gmail.com').split(',')[0].trim();
}
function cleanParams(raw, allowed) {
  const out = {};
  for (const k of allowed) {
    if (raw && raw[k] != null) out[k] = String(raw[k]).replace(/[<>]/g, '').slice(0, k === 'details' ? 1500 : 160);
  }
  return out;
}
function recipientAllowed(email, now = Date.now()) {
  const key = String(email).toLowerCase();
  const hits = (recipientLog.get(key) || []).filter((t) => now - t < PER_RECIPIENT_WINDOW_MS);
  if (hits.length >= PER_RECIPIENT_MAX) { recipientLog.set(key, hits); return false; }
  hits.push(now); recipientLog.set(key, hits);
  if (recipientLog.size > 5000) recipientLog.delete(recipientLog.keys().next().value);
  return true;
}
async function verifiedCaller(req) {
  const h = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '');
  if (!/^Bearer\s+\S+/.test(h)) return null;
  try {
    const { requireAffiliateAuth } = require('./affiliate/shared');
    return await requireAffiliateAuth(req);
  } catch (_) { return null; }
}

module.exports = async function handler(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const { templateKey, to, params } = req.body || {};
  const policy = CLIENT_POLICY[templateKey];
  if (!policy) {
    return res.status(400).json({ error: "This email type can't be sent from the browser." });
  }
  let recipient = { email: String((to && to.email) || '').trim(), name: to && to.name ? String(to.name).slice(0, 80) : undefined };
  let cleaned = cleanParams(params || {}, policy.params);

  if (policy.auth === 'self') {
    const caller = await verifiedCaller(req);
    if (!caller || !caller.email) return res.status(401).json({ error: 'Sign in first.' });
    recipient = { email: caller.email, name: recipient.name };
  } else if (policy.auth === 'admin-inbox') {
    recipient = { email: adminInbox(), name: 'LEXDEN NOVA admin' };
  } else if (templateKey === 'contact' && cleaned.topic && !CONTACT_TOPICS.includes(cleaned.topic)) {
    cleaned.topic = 'Other';
  }
  if (!EMAIL_RE.test(recipient.email)) return res.status(400).json({ error: 'A valid email address is required.' });
  if (policy.auth !== 'admin-inbox' && !recipientAllowed(recipient.email)) {
    return res.status(429).json({ error: 'Too many emails to this address. Please try again later.' });
  }

  if (!process.env.BREVO_API_KEY) {
    console.error("BREVO_API_KEY is not set");
    return res.status(500).json({ error: "Email service is not configured yet" });
  }
  if (!process.env[TEMPLATE_ENV_KEY[templateKey]]) {
    console.error(`${TEMPLATE_ENV_KEY[templateKey]} is not set`);
    return res.status(500).json({ error: `Template "${templateKey}" has no Brevo template ID configured yet` });
  }

  const result = await sendEmailGuaranteed({ templateKey, to: recipient, params: cleaned });

  if (!result.ok) {
    return res.status(200).json({ ok: true, queued: true, note: "Immediate send failed twice; queued for automatic retry." });
  }
  return res.status(200).json({ ok: true, messageId: result.messageId });
};
module.exports.CLIENT_POLICY = CLIENT_POLICY;
module.exports._resetRecipientLog = () => recipientLog.clear();
