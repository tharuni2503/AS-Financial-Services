/**
 * Headless Chrome verification for responsive layout and key interactions.
 * Uses only Node built-ins and a locally installed Chrome/Edge. No npm deps.
 * Run: npm run visual
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotsDir = path.join(root, 'docs', 'screenshots');
const reportPath = path.join(root, 'docs', 'visual-check.json');
const origin = process.env.SITE_URL || 'http://localhost:4173';
const port = Number(process.env.CDP_PORT || 9333);
const widths = [320, 360, 375, 390, 414, 430, 560, 768, 1024, 1280, 1440];
const pagesToCheck = [
  '/',
  '/loans.html',
  '/loan-detail.html?product=home-loans',
  '/lenders.html',
  '/lender-detail.html?lender=sbi',
  '/calculators.html',
  '/calculator.html?tool=emi',
  '/guides.html',
  '/guide.html?guide=when-a-balance-transfer-may-be-worth-considering',
  '/about.html',
  '/contact.html',
  '/privacy-policy.html',
  '/terms-of-use.html',
  '/this-page-does-not-exist',
  '/admin.html'
];

const chromePaths = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);
const chrome = chromePaths.find((candidate) => fs.existsSync(candidate));
if (!chrome) throw new Error('No Chrome/Edge executable found. Set CHROME_PATH.');

fs.mkdirSync(shotsDir, { recursive: true });
const profile = path.join(os.tmpdir(), 'as-visual-check-profile');
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });

const browser = spawn(chrome, [
  '--headless=new',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function endpoint() {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page');
      if (page) return page;
    } catch { /* browser still starting */ }
    await sleep(100);
  }
  throw new Error('Chrome debugging endpoint did not start');
}

const target = await endpoint();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 0;
const pending = new Map();
const listeners = new Map();
const consoleErrors = [];
const jsErrors = [];

ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
    return;
  }
  if (message.method === 'Runtime.exceptionThrown') {
    jsErrors.push(message.params.exceptionDetails.text || 'JavaScript exception');
  }
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
    consoleErrors.push(message.params.entry.text);
  }
  const queue = listeners.get(message.method);
  if (queue) {
    listeners.delete(message.method);
    queue.forEach((resolve) => resolve(message.params));
  }
};

function send(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }
    }, 30000);
  });
}

function once(method, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const queue = listeners.get(method) || [];
    queue.push(resolve);
    listeners.set(method, queue);
    setTimeout(() => {
      const current = listeners.get(method) || [];
      const index = current.indexOf(resolve);
      if (index >= 0) current.splice(index, 1);
      resolve(null);
    }, timeoutMs);
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || 'Evaluation failed';
    throw new Error(`Evaluation failed: ${detail}`);
  }
  return result.result.value;
}

async function goto(url) {
  const loaded = once('Page.loadEventFired');
  await send('Page.navigate', { url });
  await loaded;
  await evaluate('new Promise(resolve => setTimeout(resolve, 120))');
}

async function waitForAdminAuth() {
  await evaluate(`new Promise(resolve => {
    const start = Date.now();
    const check = () => {
      if (document.documentElement.classList.contains('auth-ready') || Date.now() - start > 10000) resolve(true);
      else setTimeout(check, 50);
    };
    check();
  })`);
}

async function waitForDom(expression, timeoutMs = 8000) {
  await evaluate(`new Promise(resolve => {
    const start = Date.now();
    const check = () => {
      let ready = false;
      try { ready = !!(${expression}); } catch (error) { ready = false; }
      if (ready || Date.now() - start > ${timeoutMs}) resolve(true);
      else setTimeout(check, 50);
    };
    check();
  })`);
}

async function setViewport(width, height, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile
  });
}

async function screenshot(name) {
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(shotsDir, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  return path.relative(root, file).replace(/\\/g, '/');
}

const metricsScript = `(() => {
  const viewportWidth = window.visualViewport ? window.visualViewport.width : document.documentElement.clientWidth;
  return ({
  width: window.innerWidth,
  viewportWidth,
  docWidth: document.documentElement.scrollWidth,
  bodyWidth: document.body.scrollWidth,
  overflow: document.documentElement.scrollWidth > viewportWidth + 16,
  h1: (document.querySelector('h1') || {}).textContent || '',
  brokenImages: [...document.images].filter(img => img.complete && img.naturalWidth === 0).length,
  imagesWithoutDimensions: [...document.images].filter(img => !img.getAttribute('width') || !img.getAttribute('height')).length,
  headerLinks: document.querySelectorAll('.site-header a').length,
  actionButtons: document.querySelectorAll('.action-bar__btn').length
  });
})()`;

await send('Page.enable');
await send('Runtime.enable');
await send('Log.enable');
await send('Network.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });

const results = [];
for (const width of widths) {
  await setViewport(width, width < 700 ? 844 : 900, width <= 560);
  for (const page of pagesToCheck) {
    consoleErrors.length = 0;
    jsErrors.length = 0;
    await goto(`${origin}${page}`);
    const metrics = await evaluate(metricsScript);
    results.push({ width, page, ...metrics, consoleErrors: [...consoleErrors], jsErrors: [...jsErrors] });
    if (width === 360 && page === '/') {
      await screenshot('home-360');
    }
    if (width === 390 && page === '/') {
      await screenshot('home-390');
    }
    if (width === 414 && page === '/') {
      await screenshot('home-414');
    }
    if (width === 1440 && page === '/') {
      await screenshot('home-1440');
    }
    if (width === 360 && page === '/loans.html') {
      await screenshot('loans-360');
    }
    if (width === 390 && page === '/lender-detail.html?lender=sbi') {
      await screenshot('lender-detail-390');
    }
    if (width === 768 && page === '/loans.html') {
      await screenshot('loans-768');
    }
    if (width === 1440 && page === '/loans.html') {
      await screenshot('loans-1440');
    }
    if (width === 1440 && page === '/lender-detail.html?lender=sbi') {
      await screenshot('lender-detail-1440');
    }
    if (width === 390 && page === '/admin.html') {
      await waitForAdminAuth();
      await screenshot('admin-login-390');
    }
    if (width === 1440 && page === '/admin.html') {
      await waitForAdminAuth();
      await screenshot('admin-login-1440');
    }
  }
}

// Interaction checks at a phone width and a desktop width.
await setViewport(390, 844, true);
await goto(`${origin}/calculators.html?tool=balance-transfer`);
await waitForDom(`document.querySelector('[data-key="newRate"] input[type="number"]')`);
const calculatorInteraction = await evaluate(`(() => {
  const input = document.querySelector('[data-key="newRate"] input[type="number"]');
  input.value = '7';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return {
    value: document.querySelector('[data-result-value]').textContent,
    label: document.querySelector('[data-result-label]').textContent,
    disclaimers: document.querySelectorAll('.result__note').length
  };
})()`);

await goto(`${origin}/lenders.html`);
await waitForDom(`document.querySelectorAll('.lender-card').length > 0`);
const lenderInteraction = await evaluate(`(() => {
  const tab = [...document.querySelectorAll('.filter-tab')].find(t => t.dataset.filter === 'psu');
  tab.click();
  const cards = [...document.querySelectorAll('.lender-card')];
  return {
    filter: tab?.dataset.filter || null,
    pressed: tab?.getAttribute('aria-pressed') || null,
    visible: cards.filter(c => !c.hidden).length,
    count: document.querySelector('[data-lender-count]')?.textContent || '',
    visibleCategories: cards.filter(c => !c.hidden).map(c => c.dataset.category),
    allVisibleMatchFilter: !!tab && cards.filter(c => !c.hidden).every(c => c.dataset.category === tab.dataset.filter)
  };
})()`);

await goto(`${origin}/`);
await waitForDom(`document.documentElement.getAttribute('data-app-ready') === 'true' && document.querySelector('.assistant-toggle') && document.getElementById('assistantClose') && document.querySelectorAll('#assistantSuggestions button').length > 0`, 15000);
const assistantInteraction = await evaluate(`(() => {
  document.querySelector('.assistant-toggle').click();
  const input = document.getElementById('assistantInput');
  input.value = 'Contact details';
  document.getElementById('assistantForm').requestSubmit();
  const messages = [...document.querySelectorAll('#assistantLog .msg')].map(m => m.textContent);
  return {
    open: document.body.classList.contains('assistant-open'),
    messages,
    hasPhone: messages.some(m => m.includes('+91 91827 03079')),
    assistantNote: document.querySelector('.assistant-panel__note').textContent,
    accessibleFixes: {
      brandAriaLabel: document.querySelector('.brand').getAttribute('aria-label'),
      goldInk: getComputedStyle(document.documentElement).getPropertyValue('--gold-ink').trim(),
      statementAccent: getComputedStyle(document.querySelector('.statement__text .word em') || document.body).color,
      panelInertWhenClosed: null
    }
  };
})()`);
const closedPanelInert = await evaluate(`(() => {
  const close = document.getElementById('assistantClose');
  const panel = document.getElementById('assistantPanel');
  if (!close || !panel) return null;
  close.click();
  return panel.inert;
})()`);
assistantInteraction.accessibleFixes.panelInertWhenClosed = closedPanelInert;
await evaluate(`(() => { const toggle = document.querySelector('.assistant-toggle'); if (toggle) toggle.click(); })()`);
await screenshot('home-assistant-390');

// Admin sign-in stays private and exposes no dashboard without a session.
await goto(`${origin}/admin.html`);
await waitForAdminAuth();
const adminInteraction = await evaluate(`(() => {
  const input = document.getElementById('login-password');
  const toggle = document.getElementById('login-password-toggle');
  toggle.click();
  const showsPassword = input.type === 'text' && toggle.getAttribute('aria-pressed') === 'true';
  toggle.click();
  const hidesPassword = input.type === 'password' && toggle.getAttribute('aria-pressed') === 'false';
  const parityIds = [
    'login-screen', 'login-form', 'login-email', 'login-password',
    'forgot-password-btn', 'admin-app', 'admin-sidebar', 'toast-host',
    'modal-overlay', 'lead-drawer', 'view-overview', 'view-leads',
    'view-followups', 'view-notifications', 'view-analytics',
    'view-content', 'view-partners', 'view-products',
    'products-search', 'partners-search', 'content-products-search',
    'fetch-google-reviews-btn',
    'view-audit', 'view-settings'
  ];
  return {
    showsPassword,
    hidesPassword,
    signInVisible: !document.getElementById('login-screen').classList.contains('hidden'),
    dashboardHidden: document.getElementById('admin-app').classList.contains('hidden'),
    private: (document.querySelector('meta[name="robots"]') || {}).content === 'noindex, nofollow',
    parityElementsPresent: parityIds.every((id) => !!document.getElementById(id)),
    missingParityElements: parityIds.filter((id) => !document.getElementById(id)),
    noStoredCredentials: !Object.keys(window.localStorage).some((key) => /password|token|session|credential/i.test(key))
  };
})()`);
await screenshot('admin-login-390');

// Reduced-motion check: no page-leave animation and an immediately correct result.
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
await goto(`${origin}/calculator.html?tool=emi`);
await waitForDom(`document.querySelector('[data-result-value]')`);
const reducedMotion = await evaluate(`({
  value: document.querySelector('[data-result-value]').textContent,
  expectation: document.querySelector('[data-result-value]').dataset.value,
  matches: window.matchMedia('(prefers-reduced-motion: reduce)').matches
})`);
await goto(`${origin}/`);
await waitForDom(`document.documentElement.classList.contains('motion-ready')`);
const reducedHome = await evaluate(`(() => {
  const journey = document.querySelector('[data-journey]');
  const words = [...document.querySelectorAll('[data-statement] .word')];
  const progress = document.getElementById('scrollProgress');
  return {
    motionReady: document.documentElement.classList.contains('motion-ready'),
    journeyActive: !!journey && journey.classList.contains('is-active'),
    stepsActive: journey ? [...journey.querySelectorAll('.step')].every(step => step.classList.contains('is-active')) : false,
    statementWordsVisible: words.length > 0 && words.every(word => getComputedStyle(word).opacity === '1'),
    progressPositioned: !!progress && getComputedStyle(progress).transform !== 'none'
  };
})()`);
await send('Emulation.setEmulatedMedia', { features: [] });

// Boot-error recovery state: force the same attribute site.js sets when a
// module fails, then verify the mobile notice fits and its contact links are
// usable tap targets.
await setViewport(390, 844, true);
await goto(`${origin}/`);
await waitForDom(`document.querySelector('.boot-error-banner')`);
const bootErrorUx = await evaluate(`(() => {
  document.documentElement.setAttribute('data-boot-error', 'visual-check');
  const banner = document.querySelector('.boot-error-banner');
  const rect = banner.getBoundingClientRect();
  const style = getComputedStyle(banner);
  const viewportWidth = window.visualViewport ? window.visualViewport.width : document.documentElement.clientWidth;
  return {
    visible: style.display !== 'none' && rect.width > 0 && rect.height > 0,
    direction: style.flexDirection,
    fontPx: parseFloat(style.fontSize),
    padding: style.padding,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    overflow: document.documentElement.scrollWidth > viewportWidth + 16,
    links: [...banner.querySelectorAll('a')].map((link) => {
      const linkRect = link.getBoundingClientRect();
      return {
        text: (link.textContent || '').trim(),
        width: linkRect.width,
        height: linkRect.height,
        tapTarget: linkRect.height >= 44
      };
    })
  };
})()`);
await screenshot('boot-error-390');

const report = {
  generatedAt: new Date().toISOString(),
  origin,
  widths,
  pages: pagesToCheck,
  breakpoints: results,
  interaction: { calculatorInteraction, lenderInteraction, assistantInteraction, adminInteraction, reducedMotion, reducedHome, bootErrorUx },
  summary: {
    layoutsChecked: results.length,
    overflowFailures: results.filter((r) => r.overflow).length,
    pagesWithoutH1: results.filter((r) => !r.h1).length,
    missingImageDimensions: results.reduce((sum, r) => sum + r.imagesWithoutDimensions, 0),
    jsExceptions: results.reduce((sum, r) => sum + r.jsErrors.length, 0),
    expected404Pages: results.filter((r) => r.consoleErrors.some((e) => e.includes('404 (Not Found)'))).length,
    externalNetworkWarnings: results.reduce((sum, r) => sum + r.consoleErrors.filter((e) => e.includes('ERR_')).length, 0)
  }
};
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

ws.close();
browser.kill('SIGTERM');
console.log(`Responsive check: ${report.summary.layoutsChecked} layouts, ${report.summary.overflowFailures} overflow, ${report.summary.jsExceptions} JS exceptions`);
console.log(`Report: ${path.relative(root, reportPath).replace(/\\/g, '/')}`);
