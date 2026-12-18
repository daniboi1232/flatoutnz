/* Static audit of every public page.
   Duplicate ids, unlabelled controls, heading order, alt text, meta
   lengths, JSON-LD shape, and anything that only shows up in a real DOM. */
import pw from '/opt/npm-tools/node_modules/playwright/index.js';
import fs from 'fs';

const BASE = 'http://127.0.0.1:8790';
const SKIP = new Set(['panel', 'j', 'netlify', '.git', 'css', 'fonts', 'media',
  'downloads', 'images', 'node_modules', 'pm', 'rates', 'staff']);

const dirs = fs.readdirSync('/home/claude/flatoutnz', { withFileTypes: true })
  .filter(d => d.isDirectory() && !SKIP.has(d.name)
    && fs.existsSync(`/home/claude/flatoutnz/${d.name}/index.html`))
  .map(d => `/${d.name}/`);
const pages = ['/', ...dirs.sort()];

const NEW = new Set(['/guides/', '/how-much-stuff/', '/wear-or-damage/', '/tip-load-cost/',
  '/flat-inventory/', '/bond-split/', '/split-the-bills/', '/move-out-countdown/',
  '/cleaning-time/', '/storage-or-home/']);

const b = await pw.chromium.launch();
let fails = 0, warns = 0;
const problem = (p, msg, hard = true) => {
  console.log(`  ${hard ? 'FAIL' : 'warn'}  ${p}  ${msg}`);
  hard ? fails++ : warns++;
};

for (const path of pages) {
  const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
  const consoleErrs = [];
  page.on('pageerror', e => consoleErrs.push(String(e).slice(0, 90)));
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push('console: ' + m.text().slice(0, 80)); });
  await page.goto(BASE + path, { waitUntil: 'networkidle' });

  const r = await page.evaluate(() => {
    const out = {};
    // duplicate ids
    const ids = {};
    document.querySelectorAll('[id]').forEach(e => { ids[e.id] = (ids[e.id] || 0) + 1; });
    out.dupIds = Object.entries(ids).filter(([, n]) => n > 1).map(([k]) => k);

    // every form control reachable by a name
    out.unlabelled = [];
    document.querySelectorAll('input,select,textarea,button').forEach(e => {
      if (e.type === 'hidden') return;
      const byFor = e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`);
      const wrapped = e.closest('label');
      const aria = e.getAttribute('aria-label') || e.getAttribute('aria-labelledby');
      const text = (e.textContent || '').trim();
      if (!byFor && !wrapped && !aria && !(e.tagName === 'BUTTON' && text)) {
        out.unlabelled.push(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.type ? '[' + e.type + ']' : ''));
      }
    });

    // heading order
    const hs = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h => +h.tagName[1]);
    out.h1count = hs.filter(n => n === 1).length;
    out.skips = [];
    for (let i = 1; i < hs.length; i++) if (hs[i] - hs[i - 1] > 1) out.skips.push(`h${hs[i - 1]}->h${hs[i]}`);

    out.noAlt = [...document.querySelectorAll('img')].filter(i => i.getAttribute('alt') === null).length;
    out.lang = document.documentElement.lang || '(none)';
    out.title = (document.title || '').length;
    out.desc = (document.querySelector('meta[name=description]')?.content || '').length;
    out.canon = !!document.querySelector('link[rel=canonical]');
    out.og = !!document.querySelector('meta[property="og:title"]');
    out.viewport = !!document.querySelector('meta[name=viewport]');

    out.ld = [];
    document.querySelectorAll('script[type="application/ld+json"]').forEach(s => {
      try { out.ld.push(JSON.parse(s.textContent)); } catch (e) { out.ld.push({ __bad: String(e) }); }
    });

    // empty links and links with no accessible name
    out.emptyLinks = [...document.querySelectorAll('a')]
      .filter(a => !(a.textContent || '').trim() && !a.getAttribute('aria-label') && !a.querySelector('img,svg'))
      .map(a => a.getAttribute('href')).slice(0, 3);

    // target=_blank without rel noopener
    out.unsafeBlank = [...document.querySelectorAll('a[target=_blank]')]
      .filter(a => !/noopener/.test(a.rel)).map(a => a.href).slice(0, 3);
    return out;
  });

  if (consoleErrs.length) problem(path, 'JS/console: ' + consoleErrs[0]);
  if (r.dupIds.length) problem(path, 'duplicate ids: ' + r.dupIds.join(', '));
  if (r.unlabelled.length) problem(path, 'unlabelled controls: ' + r.unlabelled.join(', '));
  if (r.h1count !== 1) problem(path, `${r.h1count} h1 elements`);
  if (r.skips.length) problem(path, 'heading skips: ' + r.skips.join(','), false);
  if (r.noAlt) problem(path, `${r.noAlt} img without alt attribute`);
  if (r.lang === '(none)') problem(path, 'no lang on <html>');
  if (!r.viewport) problem(path, 'no viewport meta');
  if (!r.canon) problem(path, 'no canonical', false);
  if (!r.og) problem(path, 'no og:title', false);
  if (r.title < 15 || r.title > 70) problem(path, `title ${r.title} chars`, !NEW.has(path));
  if (r.desc < 70 || r.desc > 165) problem(path, `meta description ${r.desc} chars`, !NEW.has(path));
  if (r.emptyLinks.length) problem(path, 'links with no accessible name: ' + r.emptyLinks.join(','));
  if (r.unsafeBlank.length) problem(path, 'target=_blank without noopener: ' + r.unsafeBlank.join(','));
  for (const ld of r.ld) {
    if (ld.__bad) problem(path, 'bad JSON-LD: ' + ld.__bad);
    else if (!ld['@context']) problem(path, 'JSON-LD without @context');
    else if (ld['@type'] === 'FAQPage') {
      const q = ld.mainEntity || [];
      if (!q.length) problem(path, 'FAQPage with no questions');
      q.forEach(x => {
        if (!x.name || !x.acceptedAnswer?.text) problem(path, 'FAQ entry missing name or answer');
      });
    }
  }
  await page.close();
}

console.log(`\n  ${pages.length} pages audited — ${fails} failures, ${warns} warnings`);
await b.close();
process.exit(fails ? 1 : 0);
