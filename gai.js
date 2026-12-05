#!/usr/bin/env node
'use strict';

/**
 * gai.js — Google AI Mode (udm=50) search CLI
 *
 * Usage:
 *   node gai.js "your query"
 *   node gai.js --stop
 *
 * Speed improvement:
 *   - The first run spawns a detached Chromium (cold start)
 *   - Later runs reuse it over CDP and keep the profile cache warm
 *   - Use --stop to close spawned Chromium after run, or use GAI_WARM=0 to disable
 *
 * Env:
 *   HEADLESS=false              show the browser
 *   GAI_WARM=0                  disable the auto warm browser
 *   GAI_USER_DATA_DIR=...       persistent profile dir (default: ./.google-search)
 *   GAI_CHANNEL=chrome|chromium chrome channel for the Playwright fallback
 *   GAI_CHROME_BIN=...          path to Chrome/Chromium binary for the warm start
 *   GAI_CDP_URL=http://127.0.0.1:9222   external browser
 *   GAI_BLOCK=""                disable asset blocking
 *   GAI_DEBOUNCE_MS=60          in-page mutation debounce
 *   GAI_TIMEOUT_MS=120000       overall timeout
 *   GAI_DEBUG=1                 timing logs to stderr
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { NodeHtmlMarkdown } = require('node-html-markdown');
const { diffWords } = require('diff');

const query = process.argv[2];

const headless = process.env.HEADLESS !== 'false';
const textMessage = '.pWvJNd';
const footer = '[data-xid="Gd7Hsc"]';
const junk = '[data-xid="Gd7Hsc"], .rBl3me, .RZmtDe, .NMq1me';
const debounceMs = Number(process.env.GAI_DEBOUNCE_MS || 60);
const overallTimeoutMs = Number(process.env.GAI_TIMEOUT_MS || 120000);
const debug = process.env.GAI_DEBUG === '1';
const userDataDir = process.env.GAI_USER_DATA_DIR || (__dirname + '/.google-search');
const cdpUrl = process.env.GAI_CDP_URL || '';
const channel = process.env.GAI_CHANNEL || 'chrome';
const warmEnabled = process.env.GAI_WARM !== '0' && !cdpUrl;
const assetBlockingEnabled = process.env.GAI_BLOCK !== '';
const activePortFile = path.join(userDataDir, 'DevToolsActivePort');
const binary = process.env.GAI_CDP_URL || '/usr/bin/chromium'

const DEFAULT_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/150.0.0.0 Safari/537.36';

const LAUNCH_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--no-first-run',
  '--no-default-browser-check',
  '--metrics-recording-only',
  '--mute-audio',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-save-password-bubble',
  '--disable-features=SigninPromo,PasswordManagerOnboarding,AutofillServerCommunication',
];

const BLOCKED_URLS = [
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.svg', '*.ico',
  '*.woff', '*.woff2', '*.ttf', '*.otf',
  '*.mp4', '*.webm', '*.mp3',
];

const nhm = new NodeHtmlMarkdown();
const startedAt = Date.now();

let previousMarkdown = '';
let finished = false;
let cleanup = async () => {};

function log(...args) {
  if (debug) console.error(`[gai +${Date.now() - startedAt}ms]`, ...args);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function flushStdout() {
  return new Promise((resolve) => process.stdout.write('', resolve));
}

function getDiffMarkdown(previous, current) {
  let output = '';
  for (const part of diffWords(previous, current)) {
    if (part.added) output += part.value;
  }
  return output;
}

function renderHtml(html) {
  if (finished || !html) return;

  const currentMarkdown = nhm
    .translate(html)
    .replace(/^(\s*\d+)\.\s/gm, '$1. ');

  if (currentMarkdown === previousMarkdown) return;

  let delta;
  if (currentMarkdown.startsWith(previousMarkdown)) {
    delta = currentMarkdown.slice(previousMarkdown.length);
  } else {
    delta = getDiffMarkdown(previousMarkdown, currentMarkdown);
  }

  if (delta) process.stdout.write(delta);
  previousMarkdown = currentMarkdown;
  log(`render ${currentMarkdown.length} chars`);
}

function installObserver({ sel, junk, debounceMs }) {
  const target = document.querySelector(sel);
  if (!target) throw new Error(`answer container not found: ${sel}`);

  let lastHtml = '';
  let lastText = null;
  let timer = null;

  const push = () => {
    const text = target.textContent;
    if (text === lastText) return;
    lastText = text;

    const clone = target.cloneNode(true);
    clone.querySelectorAll(junk).forEach((node) => node.remove());
    const html = clone.innerHTML;
    if (html === lastHtml) return;
    lastHtml = html;
    window.__gaiPush(html);
  };

  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(push, debounceMs);
  };

  new MutationObserver(schedule).observe(target, {
    subtree: true,
    childList: true,
    characterData: true,
  });

  push();
}

function extractHtml({ sel, junk }) {
  const target = document.querySelector(sel);
  if (!target) return '';
  const clone = target.cloneNode(true);
  clone.querySelectorAll(junk).forEach((node) => node.remove());
  return clone.innerHTML;
}

function readActivePort() {
  try {
    const firstLine = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/, 1)[0];
    const port = Number(firstLine);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function cdpVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const info = await res.json();
    return /Chrome|Chromium/i.test(info.Browser || '') ? info : null;
  } catch {
    return null;
  }
}

async function ensureWarmBrowser() {
  const existing = readActivePort();
  if (existing && (await cdpVersion(existing))) {
    log(`reusing warm browser on port ${existing}`);
    return `http://127.0.0.1:${existing}`;
  }
  if (existing) {
    try { fs.unlinkSync(activePortFile); } catch {}
  }

  if (!warmEnabled) return null;

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    `--user-agent=${DEFAULT_UA}`,
    ...LAUNCH_ARGS,
    ...(headless ? ['--headless=new'] : []),
    ...(isRoot ? ['--no-sandbox'] : []),
    'about:blank',
  ];

  log('spawning warm browser', binary);
  try {
    const child = spawn(binary, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    log('failed to spawn warm browser:', err.message);
    return null;
  }

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(100);
    const port = readActivePort();
    if (port && (await cdpVersion(port))) {
      log(`warm browser ready on port ${port}`);
      return `http://127.0.0.1:${port}`;
    }
  }

  log('warm browser did not become ready in time');
  return null;
}

async function stopWarmBrowser() {
  const port = readActivePort();
  if (!port || !(await cdpVersion(port))) {
    console.log('no warm browser running');
    return;
  }

  const { chromium } = await import('patchright');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const session = await browser.newBrowserCDPSession();
    await session.send('Browser.close').catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
  try { fs.unlinkSync(activePortFile); } catch {}
  console.log(`stopped warm browser on port ${port}`);
}

async function enableAssetBlocking(page) {
  if (!assetBlockingEnabled) return;
  try {
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.setBlockedURLs', { urls: BLOCKED_URLS });
    log('asset blocking enabled');
  } catch (err) {
    log('asset blocking unavailable:', err.message);
  }
}

async function openPage(chromium) {
  let endpoint = cdpUrl;
  if (!endpoint) endpoint = await ensureWarmBrowser();

  if (endpoint) {
    log('connecting over CDP', endpoint);
    const browser = await chromium.connectOverCDP(endpoint);
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = await context.newPage();
    await enableAssetBlocking(page);
    return {
      page,
      close: async () => {
        await page.close().catch(() => {});
      },
    };
  }

  log('launching persistent context', userDataDir);
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel,
    headless,
    viewport: null,
    userAgent: DEFAULT_UA,
    args: LAUNCH_ARGS,
  });
  const page = context.pages()[0] || (await context.newPage());
  await enableAssetBlocking(page);
  return {
    page,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

async function main() {
  const { chromium } = await import('patchright');

  const opened = await openPage(chromium);
  cleanup = opened.close;
  const { page } = opened;

  const deadline = Date.now() + overallTimeoutMs;
  const remaining = (min) => Math.max(min, deadline - Date.now());

  const navStarted = Date.now();
  await page.goto('https://www.google.com/search?udm=50&hl=en&q=' + encodeURIComponent(query), {
    waitUntil: 'domcontentloaded',
    timeout: remaining(5000),
  });
  log(`navigation complete (${Date.now() - navStarted}ms)`);

  await page.waitForSelector(textMessage, { timeout: remaining(5000), state: 'attached' });
  log('answer container ready');

  await page.exposeFunction('__gaiPush', (html) => renderHtml(html));
  await page.evaluate(installObserver, { sel: textMessage, junk, debounceMs });

  let timedOut = false;
  try {
    await page.waitForSelector(footer, { timeout: remaining(1000), state: 'attached' });
  } catch {
    timedOut = true;
    console.error('warning: footer not found before timeout; dumping partial answer');
  }
  log(timedOut ? 'finished (partial)' : 'footer seen');

  const html = await page.evaluate(extractHtml, { sel: textMessage, junk }).catch(() => '');
  renderHtml(html);
  finished = true;

  await opened.close();
  cleanup = async () => {};
  log(`total ${Date.now() - startedAt}ms`);
  await flushStdout();
  process.exit(0);
}

if (query === '--stop') {
  stopWarmBrowser().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (!query) {
  console.error('usage: gai "<query>"  |  gai --stop');
  process.exit(1);
} else {
  main().catch(async (err) => {
    console.error(err && err.stack ? err.stack : err);
    await cleanup().catch(() => {});
    await flushStdout().catch(() => {});
    process.exit(1);
  });
}
