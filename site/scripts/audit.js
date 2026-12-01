/**
 * Static integrity audit: internal links, local sources, page metadata,
 * sitemap targets and production-safety checks. Run: npm run audit
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTS, GUIDES, LENDERS } from '../public/assets/js/content.js';
import { PUBLIC_SITE_URL } from '../public/assets/js/site-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'public');
const expectedOrigin = new URL((process.env.PUBLIC_SITE_URL || PUBLIC_SITE_URL).replace(/\/$/, '')).origin;

function checkCanonical(file, source, pattern, label) {
  const match = source.match(pattern);
  if (!match) return;
  try {
    const url = new URL(match[1]);
    if (url.origin !== expectedOrigin) record(file, `${label} uses ${url.origin}, expected ${expectedOrigin}`);
  } catch (error) {
    record(file, `${label} is not a valid absolute URL`);
  }
}
const htmlFiles = fs.readdirSync(pub).filter((name) => name.endsWith('.html'));
const problems = [];

const record = (file, message) => problems.push(`${file}: ${message}`);
const exists = (relative) => fs.existsSync(path.join(pub, relative));

const hrefPattern = /href="([^"]+)"/g;
const srcPattern = /\b(?:src|poster)="([^"]+)"/g;

for (const file of htmlFiles) {
  const source = fs.readFileSync(path.join(pub, file), 'utf8');
  const privatePage = file === 'admin.html';

  for (const [attr, pattern] of [['href', hrefPattern], ['src', srcPattern]]) {
    for (const match of source.matchAll(pattern)) {
      const raw = match[1];
      if (/^(?:https?:|mailto:|tel:|javascript:|data:|#)/i.test(raw)) continue;
      const clean = raw.split('#')[0].split('?')[0];
      if (!clean || clean === 'index.html' && raw.startsWith('#')) continue;
      const resolved = decodeURIComponent(clean).replace(/^\/+/, '');
      if (!exists(resolved)) record(file, `broken local ${attr} → ${raw}`);
    }
  }

  // Images need a text alternative even when their source is decorative;
  // decorative images must state alt="" explicitly so assistive technology can skip them.
  for (const match of source.matchAll(/<img\\b([^>]*)>/gi)) {
    if (!/\\balt\\s*=\\s*(?:"[^"]*"|'[^']*')/i.test(match[1])) {
      record(file, 'image is missing an explicit alt attribute');
    }
  }

  // New-window external links must not expose the opener browsing context.
  for (const match of source.matchAll(/<a\\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (/\\btarget\\s*=\\s*["_']_blank["_']/i.test(attrs) &&
        !/\\brel\\s*=\\s*["'][^"']*\\bnoopener\\b/i.test(attrs)) {
      record(file, 'target=_blank link must include rel=noopener');
    }
  }

  const required = [
    ['<html lang="en"', 'missing lang attribute'],
    ['name="viewport"', 'missing viewport meta'],
    ['name="description"', 'missing description meta'],
    ['rel="canonical"', 'missing canonical'],
    ['property="og:title"', 'missing og:title'],
    ['<h1', 'missing h1']
  ];
  for (const [needle, message] of required) {
    if (!source.includes(needle)) record(file, message);
  }
  checkCanonical(file, source, /<link rel="canonical" href="([^"]+)"/, 'canonical');
  checkCanonical(file, source, /<meta property="og:url" content="([^"]+)"/, 'og:url');

  if (privatePage) {
    if (!source.includes('name="robots" content="noindex, nofollow"')) {
      record(file, 'private admin page must be noindex, nofollow');
    }
    if (!source.includes('assets/css/admin.css')) record(file, 'missing admin.css');
    if (!source.includes('assets/js/admin.js')) record(file, 'missing admin.js entry point');
    if (/siteHeaderMount|siteFooterMount|actionBarMount|assets\/js\/site\.js/.test(source)) {
      record(file, 'private admin page must not mount public chrome');
    }
  } else {
    ['siteHeaderMount', 'siteFooterMount', 'actionBarMount'].forEach((mount) => {
      if (!source.includes(`id="${mount}"`)) record(file, `missing ${mount.replace(/([A-Z])/g, ' $1').toLowerCase()}`);
    });
    if (!source.includes('assets/js/site.js')) record(file, 'missing site.js entry point');
    if (!source.includes('assets/css/fallbacks.css')) record(file, 'missing progressive-enhancement stylesheet');
    if (!source.includes('class="nojs-strip"')) record(file, 'missing no-JavaScript contact/navigation state');
    if (!source.includes('class="boot-error-banner"')) record(file, 'missing boot-error recovery state');
  }
}

// Dynamic routes referenced from content.js must resolve to real base files.
['loan-detail.html', 'guide.html', 'calculator.html', 'lender-detail.html'].forEach((file) => {
  if (!exists(file)) record('content.js', `missing ${file}`);
});
if (!exists('404.html')) record('server.cjs', 'missing 404.html');

// Sitemap must only list real static targets and known dynamic slugs.
const sitemap = fs.readFileSync(path.join(pub, 'sitemap.xml'), 'utf8');
const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
assert.ok(locs.length >= 33, 'Sitemap unexpectedly small');
assert.equal(new Set(locs).size, locs.length, 'Sitemap contains duplicate URLs');
for (const loc of locs) {
  const parsed = new URL(loc);
  if (parsed.origin !== expectedOrigin) record('sitemap.xml', `wrong canonical host in ${loc}`);
  if (parsed.pathname === '/admin.html') record('sitemap.xml', 'private admin page must not be indexed');
  const target = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || 'index.html';
  if (!exists(target)) record('sitemap.xml', `missing target ${loc}`);
  if (parsed.searchParams.has('product') && !PRODUCTS.some((p) => p.slug === parsed.searchParams.get('product'))) {
    record('sitemap.xml', `unknown product slug in ${loc}`);
  }
  if (parsed.searchParams.has('guide') && !GUIDES.some((g) => g.slug === parsed.searchParams.get('guide'))) {
    record('sitemap.xml', `unknown guide slug in ${loc}`);
  }
  if (parsed.searchParams.has('lender') && !LENDERS.some((l) => l.slug === parsed.searchParams.get('lender'))) {
    record('sitemap.xml', `unknown lender slug in ${loc}`);
  }
}

// The private console must not be crawlable.
const robots = fs.readFileSync(path.join(pub, 'robots.txt'), 'utf8');
if (!/Disallow:\s*\/admin\.html/i.test(robots)) record('robots.txt', 'admin.html must be disallowed');
const robotsSitemap = robots.match(/Sitemap:\s*(\S+)/i);
if (!robotsSitemap) record('robots.txt', 'missing sitemap URL');
else if (new URL(robotsSitemap[1]).origin !== expectedOrigin) record('robots.txt', 'wrong canonical host in sitemap URL');

// No development-only hosts should escape into production files.
for (const file of [...htmlFiles, 'robots.txt', 'sitemap.xml']) {
  const source = fs.readFileSync(path.join(pub, file), 'utf8');
  if (/localhost|127\.0\.0\.1/.test(source)) record(file, 'development host found');
}

if (problems.length) {
  console.error(`Audit failed with ${problems.length} problem(s):`);
  problems.forEach((problem) => console.error(`  - ${problem}`));
  process.exit(1);
}
console.log(`✓ Static audit passed: ${htmlFiles.length} pages, ${locs.length} sitemap URLs, all links and metadata valid`);
