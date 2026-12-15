#!/usr/bin/env node
'use strict';

// Builds the folder that GitHub Pages publishes, from an ALLOW-list.
//
// Why: when Pages publishes "from a branch", every file in the repository is
// on the public web (the repository being private does not change that):
// server code (api/, mcp/), firestore.rules, reports, data exports and, until
// now, the whole admin console. This script copies only what the storefront
// needs into one folder, and then refuses to finish if anything private slipped
// in. .github/workflows/pages-deploy.yml publishes that folder.
//
// Usage: node scripts/build-public-site.js [outDir]   (default: _site)

const fs = require('node:fs');
const path = require('node:path');

const ROOT_FILES = [
  'index.html', 'manifest.json', 'sw.js', 'robots.txt', 'sitemap.xml', 'catalog.json', 'llms.txt',
  'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
];
const ROOT_PATTERNS = [
  /^google[0-9a-f]+\.html$/,  // Google Search Console verification
  /^[0-9a-f]{32}\.txt$/,      // search-engine key file
  /^404\.html$/,
  /^favicon\.(ico|png|svg)$/,
];
const PUBLIC_DIRS = ['assets', 'css', 'js', 'product', 'feed', 'affiliate-program', 'affiliate', 'creator', 'rider', 'legal', 'collections', 'gifts', 'merchant'];
// The admin folder publishes the sign-in page only.
const ADMIN_PUBLIC_FILES = ['admin/index.html', 'admin/gate.js', 'admin/main.js'];

// Must never be published, whatever the lists above say.
const NEVER = [
  /^admin-console\//, /^admin\/admin\.js$/, /^api\//, /^mcp\//, /^node_modules\//, /^test\//, /^scripts\//,
  /^\.github\//, /^\.git\//, /^chatgpt\//, /^policies\//, /^docs\//, /\.md$/i, /^firestore\./, /^server/,
  /^package(-lock)?\.json$/, /^lexden-nova-data\.json$/, /(^|\/)env\./, /(^|\/)\.env/, /^firebase(\.test)?\.json$/,
  /^vercel\.json$/, /\.log$/i,
];

// Text that only exists inside the admin console. If any published file
// contains one of these, the build stops.
const CONSOLE_MARKERS = ['function adminDashboard(', 'const ADMIN_TABS', 'function adminCJDropshipping(', 'function adminPayments('];

function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    const rel = path.posix.join(base, entry.name);
    if (entry.isDirectory()) walk(abs, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function listPublicFiles(root) {
  const files = [];
  for (const name of fs.readdirSync(root)) {
    const abs = path.join(root, name);
    if (!fs.statSync(abs).isFile()) continue;
    if (ROOT_FILES.includes(name) || ROOT_PATTERNS.some((re) => re.test(name))) files.push(name);
  }
  for (const dir of PUBLIC_DIRS) {
    const abs = path.join(root, dir);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) walk(abs, dir, files);
  }
  for (const rel of ADMIN_PUBLIC_FILES) if (fs.existsSync(path.join(root, rel))) files.push(rel);
  return files.sort();
}

// Words that identify the admin and must not appear on the public site. Read
// from the (unpublished) Firestore rules so no copy is kept anywhere else.
function adminIdentifiers(root) {
  try {
    const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
    const m = /request\.auth\.token\.email\s*==\s*"([^"]+)"/.exec(rules);
    return m ? [m[1]] : [];
  } catch (e) { return []; }
}

function checkPublicFiles(root, files) {
  const problems = [];
  const identifiers = adminIdentifiers(root);
  for (const rel of files) {
    if (NEVER.some((re) => re.test(rel))) problems.push(`private path would be published: ${rel}`);
    if (/\.(js|mjs|html|json|txt|xml|css)$/i.test(rel)) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      for (const marker of CONSOLE_MARKERS) if (text.includes(marker)) problems.push(`admin console code found in ${rel}`);
      for (const id of identifiers) if (text.toLowerCase().includes(id.toLowerCase())) problems.push(`admin identity found in ${rel}`);
    }
  }
  return problems;
}

function buildPublicSite(root, outDir) {
  const files = listPublicFiles(root);
  const problems = checkPublicFiles(root, files);
  if (problems.length) {
    const err = new Error('Refusing to publish:\n  ' + problems.join('\n  '));
    err.problems = problems;
    throw err;
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  for (const rel of files) {
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dest);
  }
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');
  return files;
}

module.exports = { listPublicFiles, checkPublicFiles, buildPublicSite, NEVER, CONSOLE_MARKERS };

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const outDir = path.resolve(root, process.argv[2] || '_site');
  try {
    const files = buildPublicSite(root, outDir);
    console.log(`Public site: ${files.length} files copied to ${path.relative(root, outDir) || outDir}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
