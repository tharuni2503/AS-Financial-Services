/**
 * Verification script for the new frontend.
 * Checks factual content counts, calculator maths (against independently
 * stated expected values), formatting, and that every referenced local asset
 * exists. Run with: npm run check
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUSINESS, PRODUCTS, SPECIAL_PROFILES, LENDERS, TESTIMONIALS,
  FAQS, GUIDES, IMAGES, HOME_LOAN_IMAGES, LEGAL, IMAGE_SIZES, LENDER_DISCLAIMER
} from '../public/assets/js/content.js';
import { buildLenderFallback } from '../public/assets/js/lender-view.js';
import {
  emi, affordability, downPayment, balanceTransfer,
  amortizationSchedule, formatINR, formatCompactINR
} from '../public/assets/js/finance.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'public');
const read = (relative) => fs.readFileSync(path.join(pub, relative), 'utf8');
const near = (actual, expected, tolerance = 0.01) => assert.ok(
  Math.abs(actual - expected) <= tolerance,
  `Expected ${expected}, received ${actual}`
);

function checkContent() {
  assert.equal(PRODUCTS.length, 12, 'Expected 12 published loan products');
  assert.equal(SPECIAL_PROFILES.length, 12, 'Expected 12 specialised profiles');
  assert.equal(LENDERS.length, 37, 'Expected 37 published lenders');
  assert.equal(TESTIMONIALS.length, 3, 'Only 3 published Google testimonials may be shown');
  assert.equal(FAQS.length, 10, 'Expected 10 published FAQs');
  assert.ok(GUIDES.length >= 6, 'At least 6 published guides are required');
  assert.equal(new Set(PRODUCTS.map((p) => p.slug)).size, PRODUCTS.length, 'Product slugs must be unique');
  assert.equal(new Set(GUIDES.map((g) => g.slug)).size, GUIDES.length, 'Guide slugs must be unique');
  assert.equal(new Set(LENDERS.map((l) => l.slug)).size, LENDERS.length, 'Lender slugs must be unique');
  assert.ok(LENDERS.every((l) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(l.slug)), 'Lender slugs must be URL-safe');

  const counts = LENDERS.reduce((acc, lender) => {
    acc[lender.category] = (acc[lender.category] || 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(counts, { psu: 10, private: 10, nbfc: 17 }, 'Lender category split changed');

  assert.equal(BUSINESS.phoneDisplay, '+91 91827 03079');
  assert.equal(BUSINESS.whatsapp, 'https://wa.me/919182703079');
  assert.equal(BUSINESS.email, 'asfinancialservicesandsolution@gmail.com');
  assert.match(BUSINESS.address, /Medipalli/);
  assert.equal(BUSINESS.hours, 'Mon – Sat · 9:30 AM – 7:00 PM');
  assert.ok(LEGAL.privacy.sections.length && LEGAL.terms.sections.length, 'Legal copy missing');
}

function checkMaths() {
  const standard = emi(1000000, 10, 12);
  near(standard.monthly, 87915.89);
  near(standard.totalPayable, 1054990.65);
  near(standard.totalInterest, 54990.65);

  const zeroRate = emi(120000, 0, 12);
  near(zeroRate.monthly, 10000);
  near(zeroRate.totalInterest, 0);

  const capacity = affordability(100000, 20000, 10, 20);
  near(capacity.monthlyCapacity, 30000);
  near(capacity.loanAmount, 3108738.56, 0.1);

  const deposit = downPayment(5000000, 1000000, 9, 20);
  near(deposit.downPercent, 20, 0.0001);
  near(deposit.loanAmount, 4000000);
  near(deposit.monthly, 35989.04);

  const transfer = balanceTransfer(500000, 12, 9, 60);
  near(transfer.oldEmi, 11122.22);
  near(transfer.newEmi, 10379.18);
  near(transfer.monthlySaving, 743.05);
  near(transfer.totalInterestSaving, 44582.77);

  const schedule = amortizationSchedule(1000000, 10, 12);
  assert.equal(schedule.length, 12);
  near(schedule.at(-1).balance, 0, 0.001);
  near(schedule.reduce((sum, row) => sum + row.principal, 0), 1000000, 0.001);

  assert.equal(formatINR(1234567), '₹12,34,567');
  assert.equal(formatCompactINR(1234567), '₹12.3 L');
  assert.equal(formatCompactINR(25000000), '₹2.5 Cr');
}

function checkAssets() {
  const expected = new Set();
  const collect = (file) => {
    const source = read(file);
    for (const match of source.matchAll(/assets\/img\/([a-z0-9/-]+\.(?:webp|jpg|png))/g)) expected.add(match[1]);
  };
  for (const file of fs.readdirSync(pub).filter((name) => name.endsWith('.html'))) collect(file);
  for (const file of [
    'assets/js/content.js', 'assets/js/render.js', 'assets/js/pages.js',
    'assets/js/ui.js', 'assets/js/lender-view.js', 'assets/js/admin.js'
  ]) collect(file);

  Object.values(IMAGES.products).forEach((file) => expected.add(file));
  Object.values(IMAGES.guides).forEach((file) => expected.add(file));
  Object.values(HOME_LOAN_IMAGES).forEach(({ file }) => expected.add(`original/${file}`));
  // Published gallery items are sourced from /api/content, so their paths are
  // not discoverable from static HTML/JS alone. Keep them in the asset guard.
  ['banner', 'dreams', 'services', 'banks', 'instant', 'partner', 'storefront'].forEach((name) => {
    expected.add(`gallery/${name}.jpg`);
  });
  for (const file of [...expected]) {
    const match = file.match(/^(.*)-1200\.(webp|jpg)$/);
    if (!match) continue;
    expected.add(`${match[1]}-800.${match[2]}`);
    if (file.startsWith('hero-home-')) expected.add(`${match[1]}-1600.${match[2]}`);
  }
  const missing = [...expected].filter((file) => !fs.existsSync(path.join(pub, 'assets', 'img', file)));
  assert.deepEqual(missing, [], `Missing image assets: ${missing.join(', ')}`);

  ['favicon.png', 'robots.txt', 'sitemap.xml'].forEach((file) => {
    assert.ok(fs.existsSync(path.join(pub, file)), `Missing ${file}`);
  });
}

function checkAdmin() {
  const html = read('admin.html');
  const css = read('assets/css/admin.css');
  const proCss = read('assets/css/pro-light.css');
  const js = read('assets/js/admin.js');
  const backendJs = read('assets/js/backend.js');
  const syncJs = read('assets/js/admin-sync.js');
  const iconsJs = read('assets/js/icons.js');
  const dateJs = read('assets/js/date-format.js');
  const adminCalculatorJs = read('assets/js/admin-calculators.js');
  const components = read('assets/js/components.js');
  const robots = read('robots.txt');
  const server = fs.readFileSync(path.join(root, 'server.cjs'), 'utf8');
  const client = [js, backendJs, syncJs].join('\n');

  assert.match(html, /name="robots" content="noindex, nofollow"/, 'Admin page must be private');
  assert.match(html, /rel="canonical"/, 'Admin page must have a canonical URL');
  assert.match(html, /property="og:title"/, 'Admin page must have og:title');
  assert.ok(!html.includes('assets/js/site.js'), 'Admin page must not mount the public site');
  [
    'assets/css/pro-light.css', 'assets/css/admin.css', 'assets/js/admin-calculators.js',
    'assets/js/icons.js', 'assets/js/date-format.js', 'assets/js/backend.js',
    'assets/js/admin.js', 'assets/js/admin-sync.js'
  ].forEach((asset) => assert.ok(html.includes(asset), `Admin dependency missing: ${asset}`));
  assert.ok(!html.includes('assets/js/calculators.js'), 'Admin must use the renamed calculator dependency');

  [
    'login-screen', 'login-form', 'login-email', 'login-password', 'login-password-toggle',
    'forgot-password-btn', 'forgot-panel', 'reset-panel', 'admin-app', 'admin-sidebar',
    'toast-host', 'modal-overlay', 'lead-drawer', 'drawer-overlay',
    'view-overview', 'view-leads', 'view-followups', 'view-notifications',
    'view-analytics', 'view-content', 'view-partners', 'view-products',
    'view-audit', 'view-settings', 'products-search', 'partners-search',
    'content-products-search'
  ].forEach((id) => assert.ok(html.includes(`id="${id}"`), `Admin element #${id} missing`));

  assert.ok(!html.includes('id="notif-btn"'), 'Topbar notification bell must be removed');
  assert.ok(!html.includes('id="notif-menu"'), 'Topbar notification menu must be removed');

  [
    'applications', 'customers', 'reports', 'funnel', 'recovery',
    'marketing', 'growth'
  ].forEach((view) => {
    assert.ok(!html.includes(`id="view-${view}"`), `Non-enquiry admin view #view-${view} must be removed`);
    assert.ok(!html.includes(`data-view="${view}"`), `Non-enquiry admin navigation for ${view} must be removed`);
  });

  assert.match(proCss, /body/, 'Admin base stylesheet is empty');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, 'Admin reduced-motion rules missing');
  assert.match(css, /@media \(max-width: 1024px\)/, 'Admin responsive rules missing');
  assert.match(iconsJs, /as-icon-sprite/, 'Admin SVG icon sprite missing');
  assert.match(dateJs, /ASDateFormat/, 'Admin date helper missing');
  assert.match(adminCalculatorJs, /data-calc-tabs/, 'Admin calculator dependency missing');
  assert.match(syncJs, /api\/admin\/store/, 'Admin content sync missing');
  ['partnerSearch', 'productSearch', 'contentProductSearch', 'fetch-google-reviews-btn', 'publish-google-review'].forEach((needle) => {
    assert.ok(js.includes(needle), `Admin website management wiring missing: ${needle}`);
  });

  ['admin', 'super_admin', 'staff'].forEach((role) => {
    assert.ok(js.includes(`'${role}'`), `Admin role allowlist is missing ${role}`);
  });
  assert.match(js, /isAllowedAdminRole/, 'Admin role guard missing');
  assert.match(js, /clearSampleDataOnce/, 'Admin must clear old sample data');
  assert.match(backendJs, /x-csrf-token/, 'Admin client must send a CSRF token on mutations');
  assert.match(backendJs, /credentials: 'same-origin'/, 'Admin requests must use the session cookie');
  assert.match(backendJs, /localStorage\.removeItem\(TOKEN_KEY\)/, 'Legacy token cleanup missing');
  assert.ok(!/(demo@example|admin123|password123|test@test)/i.test(`${html}\n${client}`), 'Demo credential found in admin files');

  ['Full name', 'Mobile number', 'Email address', 'Product of interest', 'Loan amount', 'Employment profile', 'City', 'Anything else we should know?', 'Consent', 'Source', 'Submission ID', 'Received'].forEach((label) => {
    assert.ok(html.includes(`>${label}<`), `Enquiry list is missing the ${label} column`);
    assert.ok(js.includes(label), `Enquiry details are missing the ${label} field`);
  });

  const clientEndpoints = [
    'api/login', 'api/admin/session-status', 'api/logout', 'api/forgot-password',
    'api/reset-password', 'api/change-password', 'api/enquiries', 'api/follow-ups',
    'api/admin/analytics', 'api/admin/notifications', 'api/admin/leads',
    'api/admin/applications', 'api/admin/google-reviews', 'api/admin/resolve-logo',
    'api/admin/store', 'api/content', 'api/users',
    'api/sessions', 'api/sessions/revoke-others', 'api/audit'
  ];
  const serverEndpoints = clientEndpoints.map((path) => `/${path}`);
  serverEndpoints.push('/api/session');
  clientEndpoints.forEach((path) => assert.ok(client.includes(path), `Admin client is missing ${path}`));
  serverEndpoints.forEach((endpoint) => {
    assert.ok(server.includes(`'${endpoint}'`), `Server allowlist is missing ${endpoint}`);
  });
  [
    String.raw`enquiries\/[^/]+$`,
    String.raw`admin\/notifications\/[^/]+$`,
    String.raw`admin\/leads\/[^/]+$`,
    String.raw`admin\/applications\/[^/]+$`,
    String.raw`admin\/store\/[^/]+$`,
    String.raw`content\/[^/]+$`,
    String.raw`users\/[^/]+$`,
    String.raw`users\/[^/]+\/reset-token$`,
    String.raw`sessions\/[^/]+$`
  ].forEach((fragment) => {
    assert.ok(server.includes(fragment), `Server allowlist is missing dynamic route ${fragment}`);
  });
  assert.match(server, /adminRouteAllowed/, 'Admin proxy must enforce method-safe routes');
  assert.match(server, /forwardSetCookie/, 'Admin proxy must forward session cookies');
  assert.match(server, /admin\.html/, 'Server must mark admin.html as private');
  assert.match(components, /href="admin\.html"/, 'Admin links must stay local');
  assert.ok(!components.includes('https://as-financial.vercel.app/admin.html'), 'Live admin link still present');
  assert.match(robots, /Disallow:\s*\/admin\.html/, 'robots.txt must disallow admin.html');
}

function checkStaticFallbacks() {
  const homePage = read('index.html');
  const lenderPage = read('lenders.html');
  const renderJs = read('assets/js/render.js');
  assert.doesNotMatch(homePage, /name="description"[^>]*37 lenders/i, 'Homepage metadata must not hard-code a lender count');
  assert.doesNotMatch(lenderPage, /name="description"[^>]*37 lenders/i, 'Lender page metadata must not hard-code a lender count');
  assert.match(renderJs, /testimonialSection\.hidden = TESTIMONIALS\.length === 0/, 'Empty published testimonials must not render an empty customer-feedback section');
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
  const anchor = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const sectionsHtml = (sections) => sections.map((section) => `<section id="${anchor(section.title)}"><h2>${escapeHtml(section.title)}</h2><p>${escapeHtml(section.summary)}</p></section>`).join('');
  const navHtml = (sections) => sections.map((section) => `<a href="#${anchor(section.title)}">${escapeHtml(section.title)}</a>`).join('');
  const contact = escapeHtml(`${BUSINESS.name}, ${BUSINESS.address} · ${BUSINESS.phoneDisplay} · ${BUSINESS.email}`);

  const privacy = read('privacy-policy.html');
  assert.ok(privacy.includes(`<div id="privacyNav">${navHtml(LEGAL.privacy.sections)}</div>`), 'Privacy nav static fallback is stale');
  assert.ok(privacy.includes(`<div id="privacySections">${sectionsHtml(LEGAL.privacy.sections)}</div>`), 'Privacy sections static fallback is stale');
  assert.ok(privacy.includes(`<p id="legalContact">${contact}</p>`), 'Privacy contact static fallback is stale');

  const terms = read('terms-of-use.html');
  assert.ok(terms.includes(`<div id="termsNav">${navHtml(LEGAL.terms.sections)}</div>`), 'Terms nav static fallback is stale');
  assert.ok(terms.includes(`id="facilitatorDisclosure" style="margin:10px 0 0;font-weight:600;color:var(--navy)">${escapeHtml(LEGAL.terms.facilitatorDisclosure)}</p>`), 'Terms disclosure static fallback is stale');
  assert.ok(terms.includes(`<div id="termsSections">${sectionsHtml(LEGAL.terms.sections)}</div>`), 'Terms sections static fallback is stale');
  assert.ok(terms.includes(`<p id="legalContact">${contact}</p>`), 'Terms contact static fallback is stale');

  const imagePaths = (file) => {
    const base = `assets/img/${file}`;
    const small = file.replace('-1200.jpg', '-800.jpg');
    const size = IMAGE_SIZES[file] || [1200, 800];
    return {
      src: base,
      small: `assets/img/${small}`,
      webp: base.replace(/\.jpg$/, '.webp'),
      smallWebp: `assets/img/${small}`.replace(/\.jpg$/, '.webp'),
      width: size[0],
      height: size[1]
    };
  };

  const loanFallback = {};
  for (const product of PRODUCTS) {
    loanFallback[product.slug] = {
      title: product.title,
      crumb: product.shortTitle,
      lead: `${product.tag}. ${product.bestFor}. ${product.commonUse}.`,
      image: imagePaths(IMAGES.products[product.slug] || 'home-loans-1200.jpg'),
      bullets: product.bullets.map((item, index) => `<article class="detail-card" aria-label="${escapeHtml(item)}" style="--reveal-index:${index}">
      <span class="detail-card__mark" aria-hidden="true">✦</span>
      <span class="detail-card__num" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
      <p>${escapeHtml(item)}</p>
    </article>`).join(''),
      points: product.points.map((item) => `<li>${escapeHtml(item)}</li>`).join(''),
      documents: product.documents.map((group) => `<li><strong>${escapeHtml(group.title)}:</strong> ${escapeHtml(group.items.join(', '))}</li>`).join(''),
      disclaimer: `${product.disclaimer} ${LENDER_DISCLAIMER}`,
      related: PRODUCTS.filter((item) => item.slug !== product.slug).slice(0, 3)
        .map((item) => `<a class="calc-tile" href="loan-detail.html?product=${item.slug}">
      <span class="calc-tile__num">✦</span><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.tag)}</p>
    </a>`).join('')
    };
  }
  const loanDetail = read('loan-detail.html');
  assert.ok(loanDetail.includes(JSON.stringify(loanFallback).replace(/</g, '\\u003c')), 'Loan detail static fallback map is stale');

  const fallback = {};
  for (const guide of GUIDES) {
    const blocks = guide.body.map((block) => {
      if (block.type === 'h2') return `<h2>${escapeHtml(block.text)}</h2>`;
      if (block.type === 'ul') return `<ul>${block.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
      return `<p>${escapeHtml(block.text)}</p>`;
    }).join('');
    const note = guide.bodyAvailable ? '' : `<p class="disclaimer">This is the published summary of the guide. For a full walkthrough tailored to your profile, speak with an advisor.</p>`;
    fallback[guide.slug] = {
      title: guide.title,
      meta: `${guide.category} · ${guide.readTime}`,
      body: `<p class="section-lead">${escapeHtml(guide.excerpt)}</p>${blocks}${note}`,
      related: GUIDES.filter((item) => item.slug !== guide.slug).slice(0, 3)
        .map((item) => `<a class="calc-tile" href="guide.html?guide=${item.slug}"><span class="calc-tile__num">✦</span><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.excerpt)}</p></a>`).join(''),
      cover: imagePaths(IMAGES.guides[guide.slug] || 'guide-documents-commonly-needed-for-a-home-loan-1200.jpg')
    };
  }
  const guide = read('guide.html');
  assert.ok(guide.includes(JSON.stringify(fallback).replace(/</g, '\\u003c')), 'Guide static fallback map is stale');

  const lenderDetail = read('lender-detail.html');
  assert.ok(
    lenderDetail.includes(JSON.stringify(buildLenderFallback()).replace(/</g, '\\u003c')),
    'Lender detail static fallback map is stale'
  );
}

checkContent();
checkMaths();
checkAssets();
checkAdmin();
checkStaticFallbacks();
console.log('✓ Content facts, calculator maths, admin integration, static fallbacks and local assets verified');
