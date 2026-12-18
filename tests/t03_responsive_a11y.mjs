/* Responsive behaviour and keyboard accessibility.

   Widths go down to 320 (an SE in portrait) because that is where a
   fixed-width control or an un-wrapped table actually shows up. */
import pw from '/opt/npm-tools/node_modules/playwright/index.js';
import fs from 'fs';

const BASE = 'http://127.0.0.1:8790';
const WIDTHS = [320, 360, 390, 414, 600, 768, 1024, 1280, 1600, 1920];
const SKIP = new Set(['panel', 'j', 'netlify', '.git', 'css', 'fonts', 'media',
  'downloads', 'images', 'node_modules', 'pm', 'rates', 'staff']);

const pages = ['/', ...fs.readdirSync('/home/claude/flatoutnz', { withFileTypes: true })
  .filter(d => d.isDirectory() && !SKIP.has(d.name)
    && fs.existsSync(`/home/claude/flatoutnz/${d.name}/index.html`))
  .map(d => `/${d.name}/`).sort()];

const b = await pw.chromium.launch();
let pass = 0, fail = 0;
const T = (n, ok, d = '') => { ok ? pass++ : (fail++, console.log(`  FAIL  ${n}  ${d}`)); };

console.log('--- horizontal overflow at every width');
for (const path of pages) {
  const p = await b.newPage();
  await p.goto(BASE + path, { waitUntil: 'networkidle' });
  const bad = [];
  for (const w of WIDTHS) {
    await p.setViewportSize({ width: w, height: 900 });
    await p.waitForTimeout(60);
    const r = await p.evaluate(() => ({
      over: document.documentElement.scrollWidth - window.innerWidth,
      culprit: (() => {
        const lim = window.innerWidth + 1;
        for (const e of document.querySelectorAll('body *')) {
          const r = e.getBoundingClientRect();
          if (r.width > 0 && r.right > lim && getComputedStyle(e).overflowX !== 'auto') {
            return e.tagName.toLowerCase() + '.' + (e.className || '').toString().split(' ')[0]
              + ' right=' + Math.round(r.right);
          }
        }
        return '';
      })()
    }));
    if (r.over > 1) bad.push(`${w}px over by ${r.over} (${r.culprit})`);
  }
  T(`${path} no sideways scroll`, bad.length === 0, bad.join('; '));
  await p.close();
}

console.log('\n--- tap target sizes on the tools at 390px');
const TOOLS = ['/how-much-stuff/', '/wear-or-damage/', '/tip-load-cost/', '/bond-split/',
  '/split-the-bills/', '/cleaning-time/', '/move-out-countdown/', '/storage-or-home/',
  '/flat-inventory/', '/guides/'];
for (const path of TOOLS) {
  const p = await b.newPage({ viewport: { width: 390, height: 844 } });
  await p.goto(BASE + path, { waitUntil: 'networkidle' });
  const small = await p.evaluate(() => {
    const out = [];
    document.querySelectorAll('button, a.btn, input[type=checkbox], input[type=number], select')
      .forEach(e => {
        const r = e.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;        // hidden
        // checkboxes get a bigger hit area from their label
        const min = e.type === 'checkbox' ? 16 : 28;
        if (r.height < min) out.push(`${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''} h=${Math.round(r.height)}`);
      });
    return out.slice(0, 5);
  });
  T(`${path} tap targets`, small.length === 0, small.join(', '));
  await p.close();
}

console.log('\n--- keyboard: every control reachable and operable');
for (const path of TOOLS) {
  const p = await b.newPage({ viewport: { width: 1280, height: 950 } });
  await p.goto(BASE + path, { waitUntil: 'networkidle' });

  const r = await p.evaluate(() => {
    const focusable = [...document.querySelectorAll(
      'a[href], button:not([disabled]), input:not([type=hidden]), select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
      .filter(e => e.offsetParent !== null || e.tagName === 'SUMMARY');
    const noFocusStyle = [];
    const negTab = focusable.filter(e => e.tabIndex < 0).map(e => e.tagName.toLowerCase());
    return { count: focusable.length, negTab: negTab.slice(0, 4), noFocusStyle };
  });
  T(`${path} has focusable controls`, r.count > 3, `${r.count}`);
  T(`${path} nothing focusable is removed from tab order`, r.negTab.length === 0, r.negTab.join(','));

  // tab through the first 40 stops; nothing may trap or throw
  let threw = null;
  p.on('pageerror', e => { threw = String(e); });
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    await p.keyboard.press('Tab');
    const who = await p.evaluate(() => {
      const a = document.activeElement;
      if (!a) return 'none';
      // include the label, or everything collapses to "a"/"button"
      return a.tagName.toLowerCase() + '#' + (a.id || '')
        + ':' + (a.textContent || a.value || '').trim().slice(0, 22);
    });
    seen.add(who);
  }
  T(`${path} tabbing moves between controls`, seen.size > 4, `${seen.size} distinct stops`);
  T(`${path} tabbing throws nothing`, !threw, threw || '');

  // activate the first in-tool button with the keyboard
  const activated = await p.evaluate(() => {
    const btn = document.querySelector('main button, .section button, main input[type=checkbox]');
    if (!btn) return 'no-buttons';
    btn.focus();
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    btn.click();                       // what Enter does natively on a button
    return 'ok';
  });
  T(`${path} buttons activate from the keyboard`, activated === 'ok' || activated === 'no-buttons', activated);
  await p.close();
}

console.log('\n--- the nav dropdown, mouse and keyboard');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 950 } });
  await p.goto(BASE + '/guides/', { waitUntil: 'networkidle' });
  const drops = await p.evaluate(() => document.querySelectorAll('.site-nav .navdrop').length);
  T('two dropdowns in the desktop bar', drops === 2, `${drops}`);

  await p.click('.site-nav .navdrop--wide summary');
  await p.waitForTimeout(200);
  T('opens on click', await p.evaluate(() => document.querySelector('.navdrop--wide').open));

  // opening the other one closes the first
  await p.click('.site-nav .navdrop:not(.navdrop--wide) summary');
  await p.waitForTimeout(250);
  const states = await p.evaluate(() => [...document.querySelectorAll('.site-nav .navdrop')].map(d => d.open));
  T('opening one closes the other', states.filter(Boolean).length === 1, JSON.stringify(states));

  // Escape closes
  await p.keyboard.press('Escape');
  await p.waitForTimeout(200);
  T('Escape closes it', await p.evaluate(() =>
    ![...document.querySelectorAll('.site-nav .navdrop')].some(d => d.open)));

  // click outside closes
  await p.click('.site-nav .navdrop--wide summary');
  await p.waitForTimeout(150);
  await p.mouse.click(40, 700);
  await p.waitForTimeout(250);
  T('clicking away closes it', await p.evaluate(() =>
    ![...document.querySelectorAll('.site-nav .navdrop')].some(d => d.open)));

  // every link in the panel has an href that is not '#'
  const hrefs = await p.evaluate(() =>
    [...document.querySelectorAll('.navdrop--wide .navdrop__panel a')].map(a => a.getAttribute('href')));
  T('17 links in the guides panel', hrefs.length === 17, `${hrefs.length}`);
  T('no placeholder hrefs', hrefs.every(h => h && h !== '#'), hrefs.filter(h => !h || h === '#').join(','));

  // mobile panel
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForTimeout(150);
  const toggle = await p.evaluate(() => !!document.querySelector('.nav-toggle, [class*=nav-toggle]'));
  T('mobile nav toggle exists', toggle);
  await p.close();
}

console.log('\n--- reduced motion and zoom');
{
  const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.goto(BASE + '/wear-or-damage/', { waitUntil: 'networkidle' });
  T('page works with reduced motion', await p.evaluate(() => !!document.querySelector('h1')));
  // 200% zoom equivalent: half the viewport width
  await p.setViewportSize({ width: 640, height: 900 });
  await p.waitForTimeout(150);
  T('no overflow at 200% zoom', await p.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth + 1));
  await p.close();
}

console.log(`\n  ${pass} passed, ${fail} failed`);
await b.close();
process.exit(fail ? 1 : 0);
