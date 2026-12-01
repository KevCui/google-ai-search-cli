#!/usr/bin/env node

const { NodeHtmlMarkdown } = require('node-html-markdown');
const { diffWords } = require('diff');

const url = 'https://www.google.com/search?udm=50&hl=en&q=' + process.argv[2];
const headless = process.env.HEADLESS !== 'false';
const textMessage = '.pWvJNd';
const userDataDir = __dirname + '/.google-search';
const footer = '[data-xid="Gd7Hsc"]';
const timer = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getDiffMarkdown(previous, currrent) {
  const diffResult = diffWords(previous, currrent);
  let output = '';

  diffResult.forEach((part) => {
    if (part.added) {
      output += part.value;
    }
  });
  return output
}

async function main() {
  const { chromium } = await import('patchright');
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chrome",
    headless,
    viewport: null,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"
  });
  const page = context.pages()[0] ?? (await context.newPage());

  await page.goto(url, { waitUntil: 'domcontentloaded' });

  let previousMarkdown = '';
  while (true) {
    const stop = page.locator(footer);
    const currentHtml = await page.locator(textMessage).evaluate((el) => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('[data-xid="Gd7Hsc"], .rBl3me, .RZmtDe, .NMq1me').forEach((node) => node.remove());
      return clone.innerHTML;
    });

    const currentMarkdown = NodeHtmlMarkdown.translate(currentHtml)
      .replace(/^(\s*\d+)\.\s/gm, '$1. ');

    if (currentMarkdown !== previousMarkdown) {
      const markdown = getDiffMarkdown(previousMarkdown, currentMarkdown);
      if (markdown) console.log(markdown);
      previousMarkdown = currentMarkdown;
    }

    if ((await stop.count()) > 0) {
      await context.close();
      process.exit(0);
    }
    await sleep(timer);
  }
}

main().catch(console.error);
