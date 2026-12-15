'use strict';

// HTTP-only gates for endpoints that used to answer anyone.
//
// The CJ supplier endpoints (search, product, stock, shipping, orders, create
// order, tracking, connection test) are admin tools: they spend the supplier
// account, place real supplier orders and reveal supplier costs. Over HTTP
// they now require the verified admin's Firebase sign-in. Server code that
// calls the same handlers directly (the MCP admin tools, the fulfilment
// dispatcher, payment verification) requires the module itself and never
// passes through these gates, so it keeps working unchanged.
//
// get-product-fulfilment is used by an outside automation (Make.com), which
// has no Firebase sign-in. It accepts either the admin's sign-in or the
// server's CRON_SECRET (as "Authorization: Bearer <secret>" or an
// "x-cron-secret" header). With no CRON_SECRET configured only the admin can
// call it.

const { cronAuthorized } = require('../../server-security');

function defaultRequireAdmin(req) {
  return require('../affiliate/shared').requireAdminAuth(req);
}

function deny(res, status) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, error: status === 401 ? 'Sign in as the admin to use this.' : 'Not authorized.' });
}

// A refused sign-in is 401/403. A fault on our side (500, 503) is reported as
// such, so the admin is not told to sign in again for a server problem.
function refuseFor(res, e) {
  const status = e && e.status;
  if (status === 403 || status === 401) return deny(res, status);
  if (status === 503 || status === 500) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, error: 'Could not verify your sign-in right now. Try again in a moment.' });
  }
  return deny(res, 401);
}

function adminOnly(handler, { requireAdmin = defaultRequireAdmin } = {}) {
  return async function adminOnlyHandler(req, res) {
    if (req.method === 'OPTIONS') return handler(req, res);
    try {
      await requireAdmin(req);
    } catch (e) {
      return refuseFor(res, e);
    }
    return handler(req, res);
  };
}

function adminOrAutomation(handler, { requireAdmin = defaultRequireAdmin, env = process.env } = {}) {
  return async function adminOrAutomationHandler(req, res) {
    if (req.method === 'OPTIONS') return handler(req, res);
    if (cronAuthorized(req, env.CRON_SECRET)) return handler(req, res);
    try {
      await requireAdmin(req);
    } catch (e) {
      return refuseFor(res, e);
    }
    return handler(req, res);
  };
}

const ADMIN_ONLY_ENDPOINTS = ['cj-auth', 'cj-product', 'cj-products', 'cj-stock', 'cj-order', 'cj-orders', 'cj-shipping', 'cj-tracking'];
const AUTOMATION_ENDPOINTS = ['get-product-fulfilment'];

module.exports = { adminOnly, adminOrAutomation, ADMIN_ONLY_ENDPOINTS, AUTOMATION_ENDPOINTS };
