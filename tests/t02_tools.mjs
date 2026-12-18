/* Exhaustive functional tests for all nine tools.

   The thing these are really hunting is NaN, Infinity, "$undefined",
   negative money, totals that do not add back up, and any input that
   throws. Every number field gets fed junk on purpose. */
import pw from '/opt/npm-tools/node_modules/playwright/index.js';

const BASE = 'http://127.0.0.1:8790';
const b = await pw.chromium.launch();
let pass = 0, fail = 0;
const T = (name, ok, detail = '') => {
  if (ok) { pass++; } else { fail++; console.log(`  FAIL  ${name}  ${detail}`); }
};
const section = n => console.log(`\n--- ${n}`);

/* Junk that must never produce NaN, Infinity or a crash. */
const JUNK = ['', '0', '-1', '-9999', 'abc', '1e9', '999999999', '0.5', '1.7',
  '  ', '--5', '1,000', 'Infinity', 'NaN', '+5', '.5', '1e-9'];

const clean = s => !/NaN|Infinity|undefined|null|\$-|-\$/.test(s);

async function open(path) {
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  p.on('pageerror', e => { throw new Error(path + ' threw: ' + e); });
  await p.goto(BASE + path, { waitUntil: 'networkidle' });
  return p;
}

/* Feed every number input on a page every junk value and assert the page
   neither throws nor renders a nonsense string. */
async function fuzzNumbers(p, label, readout) {
  const ids = await p.evaluate(() =>
    [...document.querySelectorAll('input[type=number]')].map(i => i.id).filter(Boolean));
  let bad = 0;
  for (const id of ids) {
    for (const v of JUNK) {
      await p.evaluate(([id, v]) => {
        const i = document.getElementById(id);
        i.value = v;
        i.dispatchEvent(new Event('input', { bubbles: true }));
        i.dispatchEvent(new Event('change', { bubbles: true }));
      }, [id, v]);
      const out = await p.evaluate(sel => document.querySelector(sel)?.textContent ?? '', readout);
      if (!clean(out)) { bad++; console.log(`  FAIL  ${label} ${id}="${v}" -> ${out.slice(0, 70)}`); }
    }
    await p.evaluate(id => {
      const i = document.getElementById(id);
      i.value = i.defaultValue || '0';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    }, id);
  }
  T(`${label}: ${ids.length} number inputs x ${JUNK.length} junk values`, bad === 0, `${bad} bad outputs`);
}

/* ------------------------------------------------ 1. how much stuff */
section('how-much-stuff');
{
  const p = await open('/how-much-stuff/');
  const read = () => p.evaluate(() => ({
    total: document.querySelector('[id*=total],[class*=total]')?.textContent ?? '',
    all: document.body.innerText
  }));
  const n = await p.evaluate(() => document.querySelectorAll('input[type=number]').length);
  T('has item inputs', n >= 25, `${n} found`);

  // nothing selected
  await p.evaluate(() => document.querySelectorAll('input[type=number]')
    .forEach(i => { i.value = 0; i.dispatchEvent(new Event('input', { bubbles: true })); }));
  let r = await read();
  T('zero items does not NaN', clean(r.all.slice(0, 4000)));

  // everything at max
  await p.evaluate(() => document.querySelectorAll('input[type=number]')
    .forEach(i => { i.value = 99; i.dispatchEvent(new Event('input', { bubbles: true })); }));
  r = await read();
  T('everything at 99 does not NaN', clean(r.all.slice(0, 4000)));
  const m3 = (await p.evaluate(() => document.querySelector('.vol__out').innerText)
    .then(t => (t.match(/([\d,]+\.\d+)\s*m³/) || [])[1]));
  T('max load gives a finite volume', m3 && parseFloat(m3.replace(/,/g, '')) > 100, `got ${m3}`);

  await p.evaluate(() => document.querySelectorAll('input[type=number]')
    .forEach(i => { i.value = 0; i.dispatchEvent(new Event('input', { bubbles: true })); }));
  await fuzzNumbers(p, 'how-much-stuff', '.vol__out');
  await p.close();
}

/* -------------------------------------------------- 2. wear or damage */
section('wear-or-damage');
{
  const p = await open('/wear-or-damage/');
  const items = await p.evaluate(() => document.querySelectorAll('#wd-items button').length);
  T('eight item buttons', items === 8, `${items}`);

  let combos = 0, bad = 0;
  for (let i = 0; i < items; i++) {
    await p.evaluate(() => { const r = document.getElementById('wd-reset'); if (r) r.click(); });
    await p.evaluate(i => document.querySelectorAll('#wd-items button')[i].click(), i);
    const scen = await p.evaluate(() => document.querySelectorAll('#wd-whats button').length);
    if (scen < 3) { bad++; console.log(`  FAIL  item ${i} has only ${scen} scenarios`); }
    for (let j = 0; j < scen; j++) {
      await p.evaluate(j => document.querySelectorAll('#wd-whats button')[j].click(), j);
      const r = await p.evaluate(() => ({
        v: document.getElementById('wd-verdict').textContent.trim(),
        w: document.getElementById('wd-why').textContent.trim(),
        c: document.getElementById('wd-cap').textContent.trim(),
        cls: document.getElementById('wd-ans').className,
        shown: !document.getElementById('wd-step3').hidden
      }));
      combos++;
      const okV = /^(Usually fair wear and tear|Usually damage|It depends)$/.test(r.v);
      const okC = /wd__ans--(wear|damage|depends)/.test(r.cls);
      if (!okV || r.w.length < 40 || r.c.length < 40 || !okC || !r.shown) {
        bad++;
        console.log(`  FAIL  item${i}/scen${j}: verdict="${r.v}" why=${r.w.length} cap=${r.c.length} cls=${r.cls} shown=${r.shown}`);
      }
      await p.evaluate(() => document.getElementById('wd-back').click());
    }
  }
  T(`all ${combos} item/scenario combinations give a verdict, reasoning and cap note`, bad === 0, `${bad} bad`);
  T('at least 29 combinations exercised', combos >= 29, `${combos}`);

  // reset returns to step 1
  await p.evaluate(() => document.getElementById('wd-reset').click());
  const back = await p.evaluate(() => !document.getElementById('wd-step1').hidden
    && document.getElementById('wd-step3').hidden);
  T('reset returns to the first step', back);
  await p.close();
}

/* ------------------------------------------------------ 3. tip load */
section('tip-load-cost');
{
  const p = await open('/tip-load-cost/');
  const sum = () => p.evaluate(() => ({
    gen: document.getElementById('t-gen').textContent,
    grn: document.getElementById('t-grn').textContent,
    free: document.getElementById('t-free').textContent,
    all: document.getElementById('t-all').textContent,
    tips: [...document.querySelectorAll('#t-tips p')].map(x => x.textContent)
  }));
  const setAll = v => p.evaluate(v => document.querySelectorAll('#tip input[type=number]')
    .forEach(i => { i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }), v);

  await setAll(0);
  let r = await sum();
  T('empty load is $0.00 and not NaN', r.all === '$0.00' && clean(JSON.stringify(r)), JSON.stringify(r).slice(0, 90));

  // one bag only -> minimum charge
  await p.evaluate(() => { const i = document.getElementById('t-bag'); i.value = 1; i.dispatchEvent(new Event('input', { bubbles: true })); });
  r = await sum();
  T('one bag hits the $18.40 minimum', r.gen === '$18.40', r.gen);

  // free stream only must cost nothing
  await setAll(0);
  await p.evaluate(() => { const i = document.getElementById('t-fridge'); i.value = 2; i.dispatchEvent(new Event('input', { bubbles: true })); });
  r = await sum();
  T('whiteware only costs $0.00', r.all === '$0.00', r.all);
  T('free stream still reports its weight', /120 kg/.test(await p.evaluate(() => document.getElementById('t-l-free').textContent)));

  // green only, charged at the lower rate
  await setAll(0);
  await p.evaluate(() => { const i = document.getElementById('t-gbag'); i.value = 40; i.dispatchEvent(new Event('input', { bubbles: true })); });
  r = await sum();
  const grn = parseFloat(r.grn.replace(/[$,]/g, ''));
  T('400kg green = 400/1000*152.60 = $61.04', Math.abs(grn - 61.04) < 0.01, r.grn);

  // arithmetic: general + green = total
  await setAll(3);
  r = await sum();
  const g = parseFloat(r.gen.replace(/[$,]/g, '')), gr = parseFloat(r.grn.replace(/[$,]/g, ''));
  const tot = parseFloat(r.all.replace(/[$,]/g, ''));
  T('general + green = total', Math.abs(g + gr - tot) < 0.005, `${g}+${gr} vs ${tot}`);

  await setAll(0);
  await fuzzNumbers(p, 'tip-load-cost', '#t-all');
  await p.close();
}

/* ----------------------------------------------------- 4. bond split */
section('bond-split');
{
  const p = await open('/bond-split/');
  const sum = () => p.evaluate(() => ({
    rows: [...document.querySelectorAll('.bs__res')].map(r => r.querySelector('.amt').textContent),
    chk: document.getElementById('bs-chk').textContent,
    notes: document.getElementById('bs-notes').textContent
  }));
  const setPaid = arr => p.evaluate(arr => {
    const n = document.querySelectorAll('.bs__row input[type=number]');
    arr.forEach((v, i) => { if (n[i]) { n[i].value = v; n[i].dispatchEvent(new Event('input', { bubbles: true })); } });
  }, arr);
  const setDed = v => p.evaluate(v => { const i = document.getElementById('bs-ded'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }, v);

  // shares must add back to the refund
  for (const [paid, ded] of [[[1200, 1200, 1200, 1200], 0], [[1200, 1200, 1200, 1200], 600],
                             [[1800, 1200, 1200, 1200], 600], [[1, 1, 1, 5000], 123.45],
                             [[0, 0, 0, 4800], 4800], [[500, 0, 0, 0], 100]]) {
    await setPaid(paid); await setDed(ded);
    const r = await sum();
    const total = r.rows.reduce((s, x) => s + parseFloat(x.replace(/[$,]/g, '')), 0);
    const expect = Math.max(0, paid.reduce((a, c) => a + c, 0) - ded);
    T(`paid ${paid} less ${ded} -> shares sum to ${expect.toFixed(2)}`,
      Math.abs(total - expect) < 0.02 && clean(JSON.stringify(r)), `got ${total.toFixed(2)}`);
  }

  // deduction larger than the bond must clamp, never go negative
  await setPaid([1000, 1000, 1000, 1000]); await setDed(99999);
  let r = await sum();
  T('deduction over the bond clamps to zero, no negative amounts',
    r.rows.every(x => parseFloat(x.replace(/[$,]/g, '')) >= 0) && r.chk === '$0.00', JSON.stringify(r.rows));
  T('over-deduction warns the user', /whole bond/i.test(r.notes));

  // all zero
  await setPaid([0, 0, 0, 0]); await setDed(0);
  r = await sum();
  T('zero bond does not divide by zero', clean(JSON.stringify(r)), JSON.stringify(r).slice(0, 80));

  // add people to the cap, then remove to the floor
  for (let i = 0; i < 12; i++) await p.click('#bs-add');
  let count = await p.evaluate(() => document.querySelectorAll('.bs__row').length);
  T('people capped at 10', count === 10, `${count}`);
  for (let i = 0; i < 12; i++) {
    const btns = await p.evaluate(() => [...document.querySelectorAll('.bs .x')].filter(b => b.style.visibility !== 'hidden').length);
    if (!btns) break;
    await p.evaluate(() => [...document.querySelectorAll('.bs .x')].filter(b => b.style.visibility !== 'hidden')[0].click());
  }
  count = await p.evaluate(() => document.querySelectorAll('.bs__row').length);
  T('cannot remove below 2 people', count === 2, `${count}`);

  await fuzzNumbers(p, 'bond-split', '#bs-chk');
  await p.close();
}

/* ------------------------------------------------- 5. split the bills */
section('split-the-bills');
{
  const p = await open('/split-the-bills/');
  const sum = () => p.evaluate(() => ({
    rows: [...document.querySelectorAll('.sb__res')].map(r => r.querySelector('.amt').textContent),
    chk: document.getElementById('sb-chk').textContent,
    notes: document.getElementById('sb-notes').textContent
  }));
  const setDays = arr => p.evaluate(arr => {
    const n = document.querySelectorAll('.sb__row input[type=number]');
    arr.forEach((v, i) => { if (n[i]) { n[i].value = v; n[i].dispatchEvent(new Event('input', { bubbles: true })); } });
  }, arr);
  const amt = v => p.evaluate(v => { const i = document.getElementById('sb-amt'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }, v);

  for (const [days, bill] of [[[30, 30, 30, 30], 320], [[30, 12, 30, 21], 320],
                              [[1, 0, 0, 0], 100], [[7, 7, 7, 7], 0.03], [[365, 1, 1, 1], 1234.56]]) {
    await setDays(days); await amt(bill);
    const r = await sum();
    const tot = r.rows.reduce((s, x) => s + parseFloat(x.replace(/[$,]/g, '')), 0);
    T(`days ${days} of $${bill} sums back to the bill`, Math.abs(tot - bill) < 0.02 && clean(JSON.stringify(r)), `got ${tot}`);
  }

  await setDays([0, 0, 0, 0]);
  let r = await sum();
  T('nobody there does not divide by zero', clean(JSON.stringify(r)) && !/\$NaN/.test(r.chk), r.chk);

  await setDays([45, 30, 30, 30]); await amt(100);
  r = await sum();
  T('more days than the period is flagged', /more days than the bill covers/i.test(r.notes));

  await setDays([30, 30, 30, 30]);
  await fuzzNumbers(p, 'split-the-bills', '#sb-chk');
  await p.close();
}

/* ------------------------------------------------- 6. cleaning time */
section('cleaning-time');
{
  const p = await open('/cleaning-time/');
  const sum = () => p.evaluate(() => ({
    total: document.getElementById('ct-total').textContent,
    each: document.getElementById('ct-each').textContent,
    tips: document.getElementById('ct-tips').textContent
  }));

  await p.evaluate(() => document.querySelectorAll('#ct input[type=checkbox]')
    .forEach(c => { c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); }));
  let r = await sum();
  T('nothing ticked gives 0 hr and a prompt', r.total === '0 hr' && /Tick what/.test(r.each), JSON.stringify(r).slice(0, 80));

  await p.evaluate(() => document.querySelectorAll('#ct input[type=checkbox]')
    .forEach(c => { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }));

  // every condition button
  const states = await p.evaluate(() => document.querySelectorAll('#ct-state button').length);
  T('four condition buttons', states === 4, `${states}`);
  let prev = 0, mono = true;
  for (let i = 0; i < states; i++) {
    await p.evaluate(i => document.querySelectorAll('#ct-state button')[i].click(), i);
    const t = await p.evaluate(() => document.getElementById('ct-total').textContent);
    const hrs = (+(t.match(/(\d+) hr/) || [0, 0])[1]) + (+(t.match(/(\d+) min/) || [0, 0])[1]) / 60;
    if (hrs <= prev) mono = false;
    prev = hrs;
    if (!clean(t)) T(`condition ${i} output`, false, t);
  }
  T('worse condition always means more hours', mono);

  // people 1..12 and junk
  for (const v of ['1', '12', '0', '-3', 'abc', '999']) {
    await p.evaluate(v => { const i = document.getElementById('ct-people'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }, v);
    const rr = await sum();
    T(`people="${v}" stays sane`, clean(rr.each) && !/0 hr each|Infinity/.test(rr.each), rr.each.slice(0, 70));
  }

  // per-room counts
  await p.evaluate(() => { const i = document.getElementById('ct-people'); i.value = 4; i.dispatchEvent(new Event('input', { bubbles: true })); });
  for (const v of ['0', '9', '-1', 'x']) {
    await p.evaluate(v => ['c-n-bath', 'c-n-bed'].forEach(id => {
      const i = document.getElementById(id); if (i) { i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }
    }), v);
    const rr = await sum();
    T(`room count="${v}" stays sane`, clean(rr.total + rr.each), rr.total);
  }
  await p.close();
}

/* --------------------------------------------------- 7. the countdown */
section('move-out-countdown');
{
  const p = await open('/move-out-countdown/');
  const read = () => p.evaluate(() => ({
    blocks: document.querySelectorAll('.cd__blk').length,
    dates: [...document.querySelectorAll('.cd__date')].map(d => d.textContent),
    warn: document.getElementById('cd-warn').textContent.trim(),
    plan: document.getElementById('cd-plan').textContent
  }));
  const set = v => p.evaluate(v => { const i = document.getElementById('cd-date'); i.value = v; i.dispatchEvent(new Event('change', { bubbles: true })); }, v);

  let r = await read();
  T('no date shows a prompt, no blocks', r.blocks === 0 && /Pick the day/.test(r.plan));

  for (const d of ['2027-02-26', '2027-01-01', '2028-02-29', '2027-04-05', '2026-12-18', '2020-01-01', '2099-12-31']) {
    await set(d);
    r = await read();
    T(`${d}: seven blocks with real dates`,
      r.blocks === 7 && r.dates.length === 7 && r.dates.every(x => x && !/Invalid|NaN/.test(x)),
      JSON.stringify(r.dates));
  }

  await set('2020-01-01');
  r = await read();
  T('a past date says so', /been and gone/i.test(r.warn), r.warn.slice(0, 60));

  await set('');
  r = await read();
  T('clearing the date returns to the prompt', r.blocks === 0 && /Pick the day/.test(r.plan));

  // garbage straight into the value
  for (const junk of ['not-a-date', '9999-99-99', '0000-00-00', '2027-2-6']) {
    await p.evaluate(j => { const i = document.getElementById('cd-date'); i.value = j; i.dispatchEvent(new Event('input', { bubbles: true })); }, junk);
    r = await read();
    T(`junk date "${junk}" does not render Invalid Date`, !/Invalid|NaN/.test(r.plan), r.plan.slice(0, 60));
  }

  // ticking
  await set('2027-02-26');
  await p.evaluate(() => document.querySelector('.cd__t input').click());
  T('tick boxes toggle', await p.evaluate(() => document.querySelector('.cd__t input').checked));
  await p.close();
}

/* ------------------------------------------------ 8. storage or home */
section('storage-or-home');
{
  const p = await open('/storage-or-home/');
  const opts = await p.evaluate(() => {
    const qs = {};
    document.querySelectorAll('#so .so__opts button').forEach(b => {
      const q = b.getAttribute('data-q');
      (qs[q] = qs[q] || []).push(b.getAttribute('data-v'));
    });
    return qs;
  });
  const keys = Object.keys(opts);
  T('five questions', keys.length === 5, keys.join(','));

  let n = 0, bad = 0;
  const heads = new Set();
  // the full cross product
  const walk = async (i, chosen) => {
    if (i === keys.length) {
      for (const [q, v] of Object.entries(chosen)) {
        await p.evaluate(([q, v]) => document.querySelector(`[data-q="${q}"][data-v="${v}"]`).click(), [q, v]);
      }
      const r = await p.evaluate(() => ({
        head: document.querySelector('#so-answer h2')?.textContent ?? '',
        body: [...document.querySelectorAll('#so-answer p')].map(x => x.textContent).join(' '),
        why: [...document.querySelectorAll('#so-why li')].map(x => x.textContent)
      }));
      n++;
      heads.add(r.head);
      if (!r.head || r.body.length < 80 || !r.why.length || !clean(r.head + r.body + r.why.join(''))) {
        bad++;
        if (bad < 4) console.log(`  FAIL  ${JSON.stringify(chosen)} -> head="${r.head}" body=${r.body.length} why=${r.why.length}`);
      }
      return;
    }
    for (const v of opts[keys[i]]) await walk(i + 1, { ...chosen, [keys[i]]: v });
  };
  await walk(0, {});
  T(`all ${n} answer combinations return a recommendation with reasoning`, bad === 0, `${bad} bad`);
  T('more than one distinct recommendation', heads.size >= 5, `${heads.size} distinct: ${[...heads].join(' | ')}`);
  await p.close();
}

/* ---------------------------------------------------- 9. flat inventory */
section('flat-inventory');
{
  const p = await open('/flat-inventory/');
  const state = () => p.evaluate(() => ({
    rows: document.querySelectorAll('.inv tbody tr').length,
    empty: !!document.querySelector('.inv__empty'),
    sum: [...document.querySelectorAll('.inv__sumrow')].map(r => r.textContent),
    html: document.getElementById('inv-list').innerHTML
  }));
  const add = (item, who) => p.evaluate(([item, who]) => {
    document.getElementById('i-item').value = item;
    document.getElementById('i-who').value = who;
    document.getElementById('inv-add').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }, [item, who]);

  let r = await state();
  T('starts empty with a prompt', r.empty && r.rows === 0);

  // empty item is rejected
  await add('', 'Sam');
  r = await state();
  T('blank item is not added', r.rows === 0);

  // XSS attempt must be escaped, not executed
  const XSS = '<img src=x onerror="window.__pwned=1">';
  await add(XSS, '<script>window.__pwned2=1</script>');
  const pwned = await p.evaluate(() => !!(window.__pwned || window.__pwned2));
  r = await state();
  T('script injection is escaped, not executed', !pwned);
  T('injected markup is rendered as text', !/<img src=x/i.test(r.html) || !/onerror=/i.test(r.html), r.html.slice(0, 120));

  // long strings
  await add('x'.repeat(500), 'y'.repeat(200));
  r = await state();
  T('very long entries do not break the table', r.rows === 2);

  // many rows
  for (let i = 0; i < 60; i++) await add('Item ' + i, i % 3 === 0 ? 'Sam' : (i % 3 === 1 ? 'Priya' : ''));
  r = await state();
  T('62 rows render', r.rows === 62, `${r.rows}`);
  T('summary groups by person', r.sum.some(s => /Sam/.test(s)) && r.sum.some(s => /Not said yet/.test(s)), r.sum.join(' | '));

  // remove everything
  for (let i = 0; i < 70; i++) {
    const left = await p.evaluate(() => document.querySelectorAll('.inv .x').length);
    if (!left) break;
    await p.evaluate(() => document.querySelector('.inv .x').click());
  }
  r = await state();
  T('removing every row returns to the empty state', r.empty && r.rows === 0);
  await p.close();
}

console.log(`\n  ${pass} passed, ${fail} failed`);
await b.close();
process.exit(fail ? 1 : 0);
