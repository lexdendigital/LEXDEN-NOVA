'use strict';

// Where the ADMIN connector's sign-in may send an authorisation code.
//
// Before, any app could register itself with any return address (even
// javascript: links) and then send the admin a real-looking sign-in link: the
// admin's approval would hand that stranger full admin tools. Now a return
// address must be EXACTLY one of:
//   * Claude's own callback address (claude.ai / claude.com);
//   * a real ChatGPT callback shape (mcp/lib/chatgptClient.js), which also
//     honours CHATGPT_ALLOWED_GPT_IDS, so a stranger's Custom GPT is refused
//     once the owner pins their own GPT;
//   * an exact address the owner added in MCP_EXTRA_REDIRECT_URIS on Render;
//   * an app on the admin's own computer (http://localhost / 127.0.0.1), which
//     a remote attacker cannot receive.
// Any other path on those domains is refused. The sign-in page also shows the
// full return address before anything is sent.

const { isChatgptRedirect } = require('./chatgptClient');

const DEFAULT_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function extraRedirectUris(env = process.env) {
  return String(env.MCP_EXTRA_REDIRECT_URIS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function parse(value) {
  try {
    const u = new URL(String(value));
    if (u.username || u.password || u.hash) return null;
    return u;
  } catch { return null; }
}

function isLoopback(u) {
  return !!u && u.protocol === 'http:' && LOOPBACK.has(u.hostname.toLowerCase());
}

function describe(value, env = process.env) {
  const u = parse(value);
  const host = u ? u.hostname.toLowerCase() : '';
  if (u && DEFAULT_REDIRECT_URIS.includes(String(value))) return { host, kind: 'known', label: 'Claude' };
  if (u && isChatgptRedirect(value, env)) return { host, kind: 'known', label: 'ChatGPT' };
  if (u && extraRedirectUris(env).includes(String(value))) return { host, kind: 'listed', label: 'an app you listed on the server' };
  if (isLoopback(u)) return { host, kind: 'local', label: 'an app on this computer' };
  return { host, kind: 'unknown', label: 'an unrecognised app' };
}

function adminRedirectAllowed(value, env = process.env) {
  if (typeof value !== 'string' || !value || value.length > 2000) return false;
  return describe(value, env).kind !== 'unknown';
}

module.exports = { DEFAULT_REDIRECT_URIS, extraRedirectUris, adminRedirectAllowed, describe };
