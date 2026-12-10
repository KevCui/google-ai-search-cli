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
 *   - The first run spawns a detached Camoufox server (cold start)
 *   - Later runs reuse it over Playwright's websocket protocol and keep the
 *     browser cache warm
 *   - Use --stop to close the server
 *
 * Env:
 *   HEADLESS=false              show the browser (default: headless)
 *   HEADLESS=virtual            headed Firefox on a private Xvfb display (Linux)
 *   HEADLESS=virtual-gpu        headed Firefox on a private Xorg display (Linux)
 *   GAI_OS=linux|macos|windows  OS to spoof (default: the host's)
 *   GAI_BLOCK=0                 disable asset blocking (default: enabled)
 *   GAI_DEBOUNCE_MS=60          in-page mutation debounce
 *   GAI_TIMEOUT_MS=120000       overall timeout
 *   GAI_CAMOUFOX_DEBUG=1        print the config sent to Camoufox
 *   GAI_DEBUG=1                 timing logs to stderr
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { NodeHtmlMarkdown } = require('node-html-markdown');
const { diffWords } = require('diff');

const query = process.argv[2];

const headlessEnv = (process.env.HEADLESS || '').toLowerCase();
const headless =
  headlessEnv === 'false' ? false :
  headlessEnv === 'virtual' ? 'virtual' :
  headlessEnv === 'virtual-gpu' ? 'virtual-gpu' :
  true;
const validOs = ['linux', 'macos', 'windows'];
const spoofOs =
  (process.env.GAI_OS && validOs.includes(process.env.GAI_OS) ? process.env.GAI_OS :
   process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux');
const textMessage = process.env.GAI_SELECTOR_ANSWER || '.pWvJNd';
const footer = process.env.GAI_SELECTOR_FOOTER || '[data-xid="Gd7Hsc"]';
const junk = process.env.GAI_SELECTOR_JUNK || '[data-xid="Gd7Hsc"], .rBl3me, .RZmtDe, .NMq1me';
const debug = process.env.GAI_DEBUG === '1';
const debounceMs = Number(process.env.GAI_DEBOUNCE_MS) || 60;
const overallTimeoutMs = Number(process.env.GAI_TIMEOUT_MS) || 120000;
const assetBlockingEnabled = process.env.GAI_BLOCK !== '0';

const projectKey = __dirname.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(-80);
const serverStateFile = path.join(os.tmpdir(), 'gai-server-' + projectKey + '.json');

const BLOCKED_ASSET = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp4|webm|mp3)(\?|#|$)/i;

const nhm = new NodeHtmlMarkdown();
const startedAt = Date.now();

let previousMarkdown = '';
let finished = false;
let cleanup = async () => {};

const log = (...args) => debug && console.error(`[gai +${Date.now() - startedAt}ms]`, ...args);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getDiffMarkdown = (previous, current) =>
  diffWords(previous, current).reduce((s, p) => s + (p.added ? p.value : ''), '');

const renderHtml = (html) => {
  if (finished || !html) return;

  const currentMarkdown = nhm.translate(html).replace(/^(\s*\d+)\.\s/gm, '$1. ');
  if (currentMarkdown === previousMarkdown) return;

  const delta = currentMarkdown.startsWith(previousMarkdown)
    ? currentMarkdown.slice(previousMarkdown.length)
    : getDiffMarkdown(previousMarkdown, currentMarkdown);

  if (delta) process.stdout.write(delta);
  previousMarkdown = currentMarkdown;
  log(`render ${currentMarkdown.length} chars`);
};

const installObserver = ({ sel, junk, debounceMs }) => {
  const target = document.querySelector(sel);
  if (!target) throw new Error(`answer container not found: ${sel}`);

  let lastHtml = '', lastText = null, timer = null;

  const push = () => {
    const text = target.textContent;
    if (text === lastText) return;
    lastText = text;

    const clone = target.cloneNode(true);
    clone.querySelectorAll(junk).forEach((n) => n.remove());
    const html = clone.innerHTML;
    if (html === lastHtml) return;
    lastHtml = html;
    window.__gaiPush(html);
  };

  new MutationObserver(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(push, debounceMs);
  }).observe(target, { subtree: true, childList: true, characterData: true });

  push();
};

const extractHtml = ({ sel, junk }) => {
  const target = document.querySelector(sel);
  if (!target) return '';
  const clone = target.cloneNode(true);
  clone.querySelectorAll(junk).forEach((n) => n.remove());
  return clone.innerHTML;
};

const camoufoxOptions = {
  headless,
  os: spoofOs,
  enable_cache: true,
  ...(process.env.GAI_CAMOUFOX_DEBUG === '1' ? { debug: true } : {}),
};

const readServerState = () => {
  try {
    const state = JSON.parse(fs.readFileSync(serverStateFile, 'utf8'));
    if (state?.pid && state?.wsEndpoint) return state;
  } catch {}
  return null;
};

const isProcessAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const connectToServer = (firefox, endpoint) =>
  firefox.connect(endpoint, { timeout: 3000 }).catch(() => null);

const ensureWarmBrowser = async (firefox) => {
  const state = readServerState();
  if (state && isProcessAlive(state.pid)) {
    const browser = await connectToServer(firefox, state.wsEndpoint);
    if (browser) { log(`reusing warm server on port ${state.port || '?'}`); return browser; }
    log('warm server state is stale, restarting');
  }
  if (state && isProcessAlive(state.pid)) await killServer(state.pid);
  try { fs.unlinkSync(serverStateFile); } catch {}

  log('spawning warm Camoufox server');
  try {
    const childEnv = { ...process.env,
      GAI_TIMEOUT_MS: String(overallTimeoutMs),
      GAI_DEBOUNCE_MS: String(debounceMs),
    };
    const child = spawn(process.execPath, [__filename, '--serve'], {
      detached: true, stdio: 'ignore', windowsHide: true, env: childEnv,
    });
    child.unref();
  } catch (err) { log('failed to spawn warm server:', err.message); return null; }

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await sleep(200);
    const next = readServerState();
    if (next && isProcessAlive(next.pid)) {
      const browser = await connectToServer(firefox, next.wsEndpoint);
      if (browser) { log(`warm server ready at ${next.wsEndpoint}`); return browser; }
    }
  }

  log('warm server did not become ready in time');
  return null;
};

const writeServerState = (wsEndpoint) => {
  const match = /:(\d+)\//.exec(wsEndpoint);
  fs.writeFileSync(serverStateFile, JSON.stringify({
    pid: process.pid,
    port: match ? Number(match[1]) : null,
    wsEndpoint,
    startedAt: Date.now(),
  }));
};

const serve = async () => {
  const { launchServer } = await import('camoufox');

  const server = await launchServer({ ...camoufoxOptions, port: 0, ws_path: 'gai' });
  const wsEndpoint = server.wsEndpoint();
  writeServerState(wsEndpoint);
  console.log(`camoufox server listening on ${wsEndpoint}`);

  const shutdown = async () => {
    try { await server.close(); } catch {}
    try { fs.unlinkSync(serverStateFile); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

const killServer = async (pid) => {
  try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGTERM'); } catch {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && isProcessAlive(pid)) await sleep(100);
};

const stopWarmServer = async () => {
  const state = readServerState();
  if (!state || !isProcessAlive(state.pid)) {
    try { fs.unlinkSync(serverStateFile); } catch {}
    console.log('no warm server running');
    return;
  }

  await killServer(state.pid);
  try { fs.unlinkSync(serverStateFile); } catch {}
  console.log(`stopped warm server (pid ${state.pid})`);
};

const enableAssetBlocking = async (page) => {
  if (!assetBlockingEnabled) return;
  try {
    await page.route('**/*', (route) =>
      BLOCKED_ASSET.test(route.request().url()) ? route.abort() : route.continue()
    );
    log('asset blocking enabled');
  } catch (err) {
    log('asset blocking unavailable:', err.message);
  }
};

const openPage = async () => {
  const { firefox } = await import('playwright-core');

  const browser = await ensureWarmBrowser(firefox);
  if (!browser) throw new Error('warm Camoufox server unavailable: install it with `npx camoufox fetch`');

  const context = await browser.newContext({ viewport: null }).catch(e => { throw new Error('newContext timeout: ' + e.message); });
  const page = await context.newPage().catch(e => { throw new Error('newPage timeout: ' + e.message); });
  await enableAssetBlocking(page);
  return {
    page,
    close: async () => { await context.close().catch(() => {}); await browser.close().catch(() => {}); },
  };
};

const main = async () => {
  const opened = await openPage();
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

  cleanup = async () => {};
  await opened.close();
  log(`total ${Date.now() - startedAt}ms`);
  process.exit(0);
};

if (query === '--stop') {
  stopWarmServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (query === '--serve') {
  serve().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
} else if (!query) {
  console.error('usage: gai "<query>"  |  gai --stop');
  process.exit(1);
} else {
  main().catch(async (err) => {
    console.error(err && err.stack ? err.stack : err);
    await cleanup().catch(() => {});
    process.exit(1);
  });
}
