// Renders the link-preview image (1200x630) shown when the site is shared on X, Telegram,
// Discord, Slack... and, with a path, the same in another size: a post's picture (1600x900, the
// default) or the GitHub repo's social preview (1280x640, uploaded by hand in the repo's settings):
//   node scripts/make-og-image.mjs [file.png [1280x640]]
// og-screenshot.jpg is the live site (dark, SOL/USDC, Real trades, 15m, 1240x780 at 2x).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { BRAND } from '../../frontend/src/brand.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '../../frontend/public');
const data = (file, type) => `data:${type};base64,${fs.readFileSync(path.join(here, file)).toString('base64')}`;
const [first, second] = BRAND.endsWith('Terminal') ? [BRAND.slice(0, -8), 'Terminal'] : [BRAND, ''];
const fonts = [600, 700, 800].map(w => `@font-face { font-family: Inter; font-weight: ${w}; src: url(${data(`../../frontend/node_modules/@fontsource/inter/files/inter-latin-${w}-normal.woff2`, 'font/woff2')}); }`).join('');
const features = ['Open source', 'Create a market for any token', 'A chart of real trades', 'Advanced TradingView charts', 'Best price through Jupiter'];

// Sizes are in units of the image's width, so both shapes share one design.
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  ${fonts}
  * { box-sizing: border-box; margin: 0; }
  html { font-size: calc(100vw / 120); background: #0b0e11; }
  body { width: 100vw; height: 100vh; overflow: hidden; position: relative; font-family: Inter; color: #e6e9ee;
    background: radial-gradient(90rem 50rem at 80% 10%, rgba(76,141,255,.22), transparent 62%), #0b0e11; }
  .left { position: absolute; inset: 0 auto 0 6rem; width: 46rem; display: flex; flex-direction: column; justify-content: center; }
  .brand { font-size: 3.6rem; font-weight: 800; letter-spacing: -0.03em; }
  .brand span { color: #4c8dff; }
  h1 { margin-top: 2rem; font-size: 5.05rem; line-height: 1.1; white-space: nowrap; font-weight: 800; letter-spacing: -0.04em; }
  h1 em { display: block; font-style: normal; color: #2ebd85; }
  ul { margin-top: 2.8rem; padding: 0; list-style: none; font-size: 2.5rem; font-weight: 600; color: #c6cdd8; display: grid; gap: 1.1rem; }
  li { display: flex; align-items: center; gap: 1.3rem; }
  li svg { width: 2.1rem; flex: none; }
  .url { margin-top: 3rem; font-size: 2.2rem; font-weight: 700; color: #4c8dff; }
  .shot { position: absolute; left: 54rem; top: 50%; transform: translateY(-50%); width: 78rem; height: 47rem; overflow: hidden;
    border: 1px solid #2e3641; border-radius: 1.4rem; box-shadow: 0 2rem 6rem rgba(0,0,0,.6); }
  .shot img { display: block; width: 106rem; }
</style></head><body>
  <div class="left">
    <div class="brand">${first}<span>${second}</span></div>
    <h1>Trade Solana spot. <em>0% trading fees.</em></h1>
    <ul>${features.map(f => `<li><svg viewBox="0 0 20 20" fill="none" stroke="#2ebd85" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l5 5L17 5"/></svg>${f}</li>`).join('')}</ul>
    <div class="url">spotterminal.com</div>
  </div>
  <div class="shot"><img src="${data('og-screenshot.jpg', 'image/jpeg')}"></div>
</body></html>`;

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-first-run'] });
const page = await browser.newPage();
async function render(width, height, files) {
    await page.setViewport({ width, height });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    for (const file of files) await page.screenshot({ path: file, type: 'png' });
    console.log(`Wrote ${files.join(', ')}`);
}
// og.png is what the pages point at; og-image.png replaces the old app's image at its old URL,
// which link-preview caches may still reference.
await render(1200, 630, ['og.png', 'og-image.png'].map(name => path.join(out, name)));
const [file, size = '1600x900'] = process.argv.slice(2);
if (file) await render(...size.split('x').map(Number), [path.resolve(file)]);
await browser.close();
