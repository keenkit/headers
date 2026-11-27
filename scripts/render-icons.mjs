// Renders extension/icons/icon.svg to the PNG sizes Chrome uses.
// Usage: node scripts/render-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../tests/support/playwright.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const svg = fs.readFileSync(path.join(root, 'extension/icons/icon.svg'), 'utf8');
// Transparent padding per size; the store icon keeps 16 px around 96 px of artwork.
const SIZES = { 16: 0, 32: 1, 48: 2, 128: 16 };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [size, pad] of Object.entries(SIZES).map(([s, p]) => [Number(s), p])) {
    const art = size - 2 * pad;
    const sized = svg.replace('width="96" height="96"', `width="${art}" height="${art}"`);
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:${pad}px;background:transparent">${sized}</body></html>`);
    const out = path.join(root, `extension/icons/icon-${size}.png`);
    await page.screenshot({ path: out, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    console.log('wrote', path.relative(root, out));
  }
} finally {
  await browser.close();
}
