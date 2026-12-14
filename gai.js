#!/usr/bin/env node
'use strict';

/**
 * gai.js — Google AI Mode (udm=50) search CLI
 *
 * Usage:
 *   node gai.js "your query"
 *
 * Env:
 *   HEADLESS=false              show the browser (default: headless)
 *   HEADLESS=virtual            headed Firefox on a private Xvfb display (Linux)
 *   HEADLESS=virtual-gpu        headed Firefox on a private Xorg display (Linux)
 *   GAI_OS=linux|macos|windows  OS to spoof (default: the host's)
 *   GAI_PROFILE_DIR=path        persistent Camoufox profile (default: .google-search)
 *   GAI_BLOCK=0                 disable asset blocking (default: enabled)
 *   GAI_DEBOUNCE_MS=60          in-page mutation debounce
 *   GAI_TIMEOUT_MS=120000       overall timeout
 *   GAI_CAMOUFOX_DEBUG=1        print the config sent to Camoufox
 *   GAI_DEBUG=1                 timing logs to stderr
 */

const fs = require('fs');
const path = require('path');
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

const profileDir = process.env.GAI_PROFILE_DIR || path.join(__dirname, '.google-search');

const BLOCKED_ASSET = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp4|webm|mp3)(\?|#|$)/i;

const nhm = new NodeHtmlMarkdown();
const startedAt = Date.now();

let previousMarkdown = '';
let finished = false;

const log = (...args) => debug && console.error(`[gai +${Date.now() - startedAt}ms]`, ...args);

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
  exclude_addons: ['UBO'],
  firefox_user_prefs: {
    'browser.sessionstore.resume_from_crash': false,
    'browser.startup.page': 0,
    'browser.newtabpage.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'toolkit.telemetry.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'app.update.auto': false,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
  },
  enable_cache: true,
  telemetry: false,
  persistent_context: true,
  user_data_dir: profileDir,
  viewport: null,
  ...(process.env.GAI_CAMOUFOX_DEBUG === '1' ? { debug: true } : {}),
};


const enableAssetBlocking = async (page) => {
  if (!assetBlockingEnabled) return;
  try {
    await page.route(BLOCKED_ASSET, (route) => route.abort());
    log('asset blocking enabled');
  } catch (err) {
    log('asset blocking unavailable:', err.message);
  }
};

const importCamoufox = async () => {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const code = warning?.code ?? (typeof args[0] === 'object' ? args[0]?.code : args[1]);
    if (code === 'CAMOUFOX_RENAMED') return;
    emitWarning.call(process, warning, ...args);
  };
  try {
    return await import('camoufox');
  } finally {
    process.emitWarning = emitWarning;
  }
};

const openPage = async () => {
  const { Camoufox } = await importCamoufox();

  fs.mkdirSync(profileDir, { recursive: true });
  let context;
  try {
    context = await Camoufox(camoufoxOptions);
  } catch (err) {
    throw new Error(`could not open the persistent profile ${profileDir}: ${err.message}`);
  }

  const page = context.pages()[0] || await context.newPage();
  await enableAssetBlocking(page);
  return {
    page,
    close: async () => { await context.close().catch(() => {}); },
  };
};

const main = async () => {
  const opened = await openPage();
  try {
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

    let footerSeen = true;
    try {
      await page.waitForSelector(footer, { timeout: remaining(1000), state: 'attached' });
    } catch {
      footerSeen = false;
      console.error('warning: footer not found before timeout; dumping partial answer');
    }
    log(footerSeen ? 'footer seen' : 'finished (partial)');

    const html = await page.evaluate(extractHtml, { sel: textMessage, junk }).catch(() => '');
    renderHtml(html);
    finished = true;
  } finally {
    await opened.close();
  }
  log(`total ${Date.now() - startedAt}ms`);
};

if (!query) {
  console.error('usage: gai "<query>"');
  process.exit(1);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
