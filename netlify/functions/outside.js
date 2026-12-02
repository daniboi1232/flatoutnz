/* =====================================================================
   The two surfaces outside the panel
   =====================================================================
   One function serving two kinds of outsider:

     a CONTRACTOR, at /rates/, who arrives on a signed-once link with
     no password, to keep their own rate card current and to answer
     job orders;

     a named PERSON AT AN AGENCY, at /pm/, who signs in with a code to
     see every property they manage.

   WHY THIS IS NOT PART OF panel-data.js
   -------------------------------------
   The panel is built so that a signed-in person sees everything and
   roles subtract from that. The read-only sync proved the subtract
   model works, but it only has to hold for a login Dan controls.

   For an outsider the default has to point the other way: they see
   NOTHING, and each payload below adds exactly the fields that person
   needs. One missed subtraction in the panel would hand a contractor
   every other contractor's rates, or hand a property manager the
   margin on their own job. There is no equivalent mistake available
   here, because nothing is ever copied wholesale into a response.

   That is the same discipline panel-public.js uses for customer job
   pages, and this is deliberately modelled on it rather than on the
   panel.
   ===================================================================== */

import { getStore } from '@netlify/blobs';
import {
  readSession, readCookie, signSession, cookieHeader, checkCode,
  OUTSIDE_COOKIE, AUD_PM, AUD_CONTRACTOR, audOf, outsideHours,
  b64url, MAX_ATTEMPTS, backoffMs
} from '../shared/session.js';

const STORE = 'flatout-panel';
const LINK_PREFIX = 'clink/';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ 'content-type': 'application/json',
      'cache-control': 'no-store' }, headers)
  });

export default async (req) => {
  const secret = process.env.PANEL_SECRET || '';
  if (!secret || secret.length < 24) {
    return json({ error: 'Not configured.' }, 503);
  }
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const store = getStore({ name: STORE, consistency: 'strong' });
  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad request.' }, 400); }
  const action = String(body.action || '');

  try {
    /* ---- the contractor's side ---- */
    if (action === 'contractor') {
      const who = await contractorFromToken(store, body.token);
      if (!who) return json({ error: 'That link is no longer valid.' }, 401);
      return json(await contractorView(store, who));
    }

    if (action === 'contractorPropose') {
      const who = await contractorFromToken(store, body.token);
      if (!who) return json({ error: 'That link is no longer valid.' }, 401);
      return json(await contractorPropose(store, who, body));
    }
    if (action === 'contractorWithdraw') {
      const who = await contractorFromToken(store, body.token);
      if (!who) return json({ error: 'That link is no longer valid.' }, 401);
      delete who.proposal;
      await store.setJSON('contractor/' + who.id, who);
      return json({ ok: true });
    }

    /* ---- the agency side ---- */
    if (action === 'pmSignIn') return await pmSignIn(store, body, secret);
    if (action === 'pmSignOut') {
      return json({ ok: true }, 200,
        { 'set-cookie': cookieHeader('', 0, OUTSIDE_COOKIE) });
    }
    if (action === 'pm') {
      const who = await pmFromCookie(store, req, secret);
      if (who instanceof Response) return who;
      return json(await pmView(store, who));
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (err) {
    console.error('outside failed:', err);
    return json({ error: 'Something went wrong. Nothing was changed.' }, 500);
  }
};

/* =====================================================================
   The contractor
   ===================================================================== */

async function linkHash(token) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return b64url(bytes);
}

/* The link is the credential, so this is the whole of the check: hash
   what arrived, look it up, and make sure the contractor it names
   still exists and still holds that hash. The last part matters — a
   revoked link's record is deleted, but checking both ends means a
   stale index entry can never resurrect one. */
async function contractorFromToken(store, token) {
  const t = String(token || '');
  if (t.length < 20 || t.length > 200) return null;
  const rec = await store.get(LINK_PREFIX + await linkHash(t), { type: 'json' })
    .catch(() => null);
  if (!rec || !rec.contractorId) return null;
  const c = await store.get('contractor/' + rec.contractorId, { type: 'json' })
    .catch(() => null);
  if (!c) return null;
  const expect = await linkHash(t);
  if (c.linkHash !== expect) return null;
  return c;
}

/* What a contractor is sent. Built field by field, and deliberately
   missing: what FlatOut charges the customer, any other contractor,
   anything about the partnership's money. They see their own work,
   their own rates and their own money.

   The customer's name and address appear only for a job they have
   actually been given, because they have to turn up at it. */
async function contractorView(store, c) {
  const jobs = await allOf(store, 'job');
  const business = await store.get('business', { type: 'json' }).catch(() => null);

  const mine = [];
  for (const j of jobs) {
    if (!j || !j.sections) continue;
    for (const [key, sec] of Object.entries(j.sections)) {
      if (!sec || sec.contractorId !== c.id) continue;
      const po = (j.pos || []).find(p => p.key === key);
      /* No job order means Dan has not sent them this work yet, so it
         is not theirs to see. Scoping is not a commitment. */
      if (!po) continue;
      mine.push({
        po: po.no,
        service: key,
        status: po.status || 'sent',
        sentAt: po.sentAt || '',
        on: (j.cust && j.cust.moveDate) || '',
        address: (j.cust && j.cust.address) || '',
        customer: (j.cust && j.cust.name) || '',
        /* Their lines at their rates — what THEY will be paid, never
           what the customer is charged. */
        lines: Object.entries(sec.lines || {}).map(([iid, qty]) => {
          const f = (sec.frozen && sec.frozen[iid]) || null;
          const live = (c.items || []).find(i => i.id === iid) || null;
          const item = f || live;
          if (!item) return null;
          /* A line frozen as FlatOut's own labour is not money owed to
             them and must not appear on their list at all. */
          if (f ? (f.us && f.cat === 'labour') : false) return null;
          return { name: item.name, qty, rate: item.rate, unit: item.unit || '',
            amount: Math.round(qty * item.rate * 100) / 100 };
        }).filter(Boolean),
        access: sec.access || [],
        notes: sec.notes || '',
        paid: (po.paid || []).map(x => ({ amount: x.amount, on: x.on, method: x.method || '' })),
        jobDone: (j.stage || 0) >= 7,
        cancelled: j.status === 'cancelled'
      });
    }
  }
  mine.forEach(o => {
    o.owed = Math.round(o.lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
    o.paidTotal = Math.round(o.paid.reduce((t, p) => t + (Number(p.amount) || 0), 0) * 100) / 100;
    o.left = Math.round(Math.max(0, o.owed - o.paidTotal) * 100) / 100;
  });
  mine.sort((a, b) => String(b.on).localeCompare(String(a.on)));

  return {
    contractor: {
      id: c.id, name: c.name, services: c.services || [],
      phone: c.phone || '', email: c.email || '',
      /* Their own card, as it stands. */
      items: (c.items || []).map(i => ({
        id: i.id, name: i.name, shown: i.shown || '', desc: i.desc || '',
        unit: i.unit, type: i.type, rate: i.rate, section: i.section,
        attendance: !!i.attendance
      })),
      bank: c.bank || '', gst: c.gst || '',
      insurance: c.insurance || null,
      /* A proposal they have already sent and Dan has not answered. */
      proposal: c.proposal || null
    },
    orders: mine,
    totals: {
      owed: round2(mine.filter(o => !o.cancelled).reduce((t, o) => t + o.left, 0)),
      paid: round2(mine.reduce((t, o) => t + o.paidTotal, 0))
    },
    /* Enough to know who they are dealing with. No bank details, no
       GST position, no terms. */
    business: business
      ? { name: business.name || 'FlatOut NZ', phone: business.phone || '',
          email: business.email || '' }
      : { name: 'FlatOut NZ', phone: '', email: '' }
  };
}

/* ---------- what a contractor sends back ----------------------------
   EVERYTHING is a proposal. Nothing a contractor types changes their
   card until Dan approves it.

   For the rates that is obvious: a card that can change itself can
   reprice a job that has been quoted and not yet invoiced.

   For the bank account it matters more. Anyone holding the link could
   otherwise point payments at a different account, and a changed
   account number is the oldest fraud there is — it looks exactly like
   an admin update until the money is gone. The same goes for their
   email address, which is where job orders are sent.

   So there is one review screen in the panel and one answer, and the
   contractor can see what they have sent and withdraw it. Friction
   that is the point rather than a cost. */
const SERVICE_KEYS = ['cleaning', 'rubbish', 'moving', 'storage'];
const UNITS_MAX = 40;

function cleanLine(v) {
  const out = {};
  if (v.rate !== undefined) {
    const r = Math.round(Number(v.rate) * 100) / 100;
    /* A rate of zero is a real answer — some lines are included — but
       a negative one or a six-figure one is a typo, and a typo that
       reaches a quote is worse than a refusal. */
    if (!(r >= 0 && r <= 100000)) return null;
    out.rate = r;
  }
  if (v.desc !== undefined) out.desc = String(v.desc).trim().slice(0, 400);
  if (v.name !== undefined) {
    const n = String(v.name).trim().slice(0, 120);
    if (!n) return null;
    out.name = n;
  }
  if (v.unit !== undefined) out.unit = String(v.unit).trim().slice(0, UNITS_MAX);
  if (v.attendance !== undefined) out.attendance = !!v.attendance;
  if (v.remove !== undefined) out.remove = !!v.remove;
  return Object.keys(out).length ? out : null;
}

async function contractorPropose(store, c, body) {
  const sent = body.proposal || {};
  const lines = {};
  for (const [iid, v] of Object.entries(sent.lines || {})) {
    if (!(c.items || []).some(i => i.id === iid)) continue;   // not their line
    const clean = cleanLine(v || {});
    if (clean) lines[iid] = clean;
  }

  /* New lines they want adding. Capped, because a form that can add
     unlimited rows is a form that can fill the store. */
  const added = (Array.isArray(sent.added) ? sent.added : []).slice(0, 40)
    .map(v => {
      const name = String((v && v.name) || '').trim().slice(0, 120);
      const section = SERVICE_KEYS.includes(v && v.section) ? v.section : '';
      const rate = Math.round(Number(v && v.rate) * 100) / 100;
      if (!name || !section || !(rate >= 0 && rate <= 100000)) return null;
      return { name, section, rate,
        unit: String((v && v.unit) || 'Job').trim().slice(0, UNITS_MAX),
        type: v && v.type === 'hourly' ? 'hourly' : 'fixed',
        desc: String((v && v.desc) || '').trim().slice(0, 400),
        attendance: !!(v && v.attendance) };
    }).filter(Boolean);

  const d = sent.details || {};
  const details = {};
  if (d.phone !== undefined) details.phone = String(d.phone).trim().slice(0, 40);
  if (d.email !== undefined) details.email = String(d.email).trim().slice(0, 160);
  if (d.bank !== undefined) details.bank = String(d.bank).trim().slice(0, 40);
  if (d.gst !== undefined) details.gst = String(d.gst).trim().slice(0, 40);
  if (Array.isArray(d.services)) {
    details.services = d.services.filter(k => SERVICE_KEYS.includes(k));
  }
  if (Array.isArray(d.areas)) {
    details.areas = d.areas.map(a => String(a).trim().slice(0, 60))
      .filter(Boolean).slice(0, 30);
  }

  /* When they want it to start. Their answer, not a promise: the panel
     shows it on the review and Dan decides. Anything that is not a
     plain date is dropped rather than guessed at. */
  const from = /^\d{4}-\d\d-\d\d$/.test(String(sent.from || '')) ? String(sent.from) : '';

  if (!Object.keys(lines).length && !added.length && !Object.keys(details).length) {
    return { error: 'Nothing was changed.' };
  }

  c.proposal = {
    at: new Date().toISOString(),
    lines, added, details, from,
    note: String(sent.note || '').trim().slice(0, 600)
  };
  await store.setJSON('contractor/' + c.id, c);
  return { ok: true, proposal: c.proposal };
}

/* =====================================================================
   The person at an agency
   ===================================================================== */

/* Sign-in is by email and code. The email names the record; the code
   proves it. Attempts are counted on the record, with the same delay
   and lockout the panel uses, because six digits is a million
   possibilities and a script would otherwise walk them. */
async function pmSignIn(store, body, secret) {
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').replace(/\D/g, '');
  if (!email || code.length !== 6) {
    return json({ error: 'Your email address and the six-digit code.' }, 400);
  }

  const clients = await allOf(store, 'client');
  const c = clients.find(x => x && String(x.email || '').trim().toLowerCase() === email);

  /* The same answer whether the address is unknown or the code is
     wrong. Telling them which would turn this into a way to find out
     who FlatOut works with. */
  const no = () => json({ error: 'That did not match. Check the code and try again.' }, 401);
  if (!c || !c.codeHash || !c.codeSalt || c.active === false) return no();

  const tries = Number(c.tries) || 0;
  if (tries >= MAX_ATTEMPTS) {
    return json({ error: 'Too many tries. Ask FlatOut for a new code.' }, 429);
  }
  const wait = backoffMs(tries);
  if (wait) await new Promise(r => setTimeout(r, wait));

  const good = await checkCode(code, c.codeSalt, c.codeHash);
  if (!good) {
    c.tries = tries + 1;
    c.lastTry = new Date().toISOString();
    await store.setJSON('client/' + c.id, c);
    return no();
  }

  c.tries = 0;
  c.lastSeen = new Date().toISOString();
  await store.setJSON('client/' + c.id, c);

  const now = Date.now();
  const hours = outsideHours(AUD_PM);
  const token = await signSession({
    aud: AUD_PM, cid: c.id, agencyId: c.agencyId, name: c.name,
    iat: now, exp: now + hours * 3600 * 1000
  }, secret);

  return json({ ok: true, name: c.name }, 200,
    { 'set-cookie': cookieHeader(token, hours * 3600, OUTSIDE_COOKIE) });
}

/* Their session, checked against the stored record every time, for the
   same reason the panel's is: a code reissued or a person switched off
   must take effect now and not when the fortnight runs out. */
async function pmFromCookie(store, req, secret) {
  const token = readCookie(req.headers.get('cookie') || '', OUTSIDE_COOKIE);
  const session = token && await readSession(token, secret);
  if (!session || audOf(session) !== AUD_PM || !session.cid) {
    return json({ error: 'signed-out' }, 401);
  }
  const c = await store.get('client/' + session.cid, { type: 'json' }).catch(() => null);
  if (!c || c.active === false) return json({ error: 'signed-out' }, 401);

  const codeSetAt = Date.parse(c.codeSetAt || '') || 0;
  const iat = Number(session.iat) || 0;
  if (codeSetAt && iat && codeSetAt > iat) return json({ error: 'signed-out' }, 401);

  /* So the panel can tell a portal somebody uses from one nobody has
     opened since it was set up. Throttled the same way the panel's is. */
  const was = Date.parse(c.lastSeen || '') || 0;
  if (Date.now() - was > 10 * 60 * 1000) {
    c.lastSeen = new Date().toISOString();
    await store.setJSON('client/' + c.id, c);
  }
  return c;
}

/* What an agency is sent. Their properties, their jobs, in their
   language — and nothing about what FlatOut pays a contractor or keeps
   as margin, which is the number they would most like and have no
   business seeing. */
async function pmView(store, client) {
  const [props, jobs, agencies, docs] = await Promise.all([
    allOf(store, 'property'), allOf(store, 'job'),
    allOf(store, 'agency'), allOf(store, 'document')
  ]);

  const agency = agencies.find(a => a && a.id === client.agencyId) || null;
  const mine = props.filter(p => p && p.agencyId === client.agencyId);
  const byId = new Map(mine.map(p => [p.id, p]));

  const rows = [];
  for (const j of jobs) {
    if (!j || !byId.has(j.propertyId)) continue;
    const p = byId.get(j.propertyId);
    const care = j.aftercare || {};
    rows.push({
      jobId: j.id,
      propertyId: p.id,
      address: p.address,
      suburb: p.suburb || '',
      on: (j.cust && j.cust.moveDate) || '',
      tenant: (j.cust && j.cust.name) || '',
      services: Object.keys(j.sections || {}),
      /* Four words, not seven stages. A property manager does not care
         that a job is at stage 5; they care whether they can re-let
         the flat. */
      state: j.status === 'cancelled' ? 'Cancelled'
        : (j.stage || 0) >= 7 ? (care.bond === 'returned' ? 'Bond back' : 'Done')
        : (j.stage || 0) >= 4 ? 'In progress' : 'Booked',
      bond: care.bond || '',
      bondWithheld: Number(care.bondAmount || 0),
      /* What they owe and what they have paid. Not what it cost us. */
      total: round2(Number(j.pricedTotal) || priced(j)),
      paid: round2((j.payments || []).reduce((t, x) => t + (Number(x.amount) || 0), 0)),
      documents: docs
        .filter(d => d && d.jobId === j.id && !d.orphanedFrom)
        .map(d => ({ no: d.no, type: d.type, on: d.issuedAt || '', total: d.total }))
    });
  }
  rows.sort((a, b) => String(b.on).localeCompare(String(a.on)));

  const settled = rows.filter(r => r.bond && r.bond !== 'unknown' && r.bond !== 'na');
  return {
    who: { name: client.name, title: client.title || '',
      agency: agency ? agency.name : '', notify: client.notify || {} },
    properties: mine.map(p => ({
      id: p.id, address: p.address, suburb: p.suburb || '',
      /* Their own notes about their own property. The access notes are
         theirs — they are usually the ones who gave them to us. */
      access: p.access || '', standing: p.standing || { sections: [], notes: '' },
      jobs: rows.filter(r => r.propertyId === p.id).length
    })),
    jobs: rows,
    summary: {
      properties: mine.length,
      turnarounds: rows.filter(r => r.state === 'Done' || r.state === 'Bond back').length,
      bondBack: settled.filter(r => r.bond === 'returned').length,
      bondSettled: settled.length
    }
  };
}

/* =====================================================================
   shared
   ===================================================================== */

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

/* A job's price to the customer. Taken from the frozen total where
   there is one; otherwise worked out the same way the panel does, so
   an agency is never shown a figure the panel would disagree with. */
const HOUSE_MARGIN = 0.15;
function priced(job) {
  let cost = 0;
  for (const sec of Object.values(job.sections || {})) {
    for (const [iid, qty] of Object.entries(sec.lines || {})) {
      const f = (sec.frozen && sec.frozen[iid]) || null;
      if (f) cost += qty * (Number(f.rate) || 0);
    }
  }
  const m = typeof job.commission === 'number' ? job.commission : HOUSE_MARGIN;
  return cost / (1 - m);
}

/* Both sources, unioned — the same rule the rest of the store uses,
   because list() cannot see a record written in the last minute. */
async function allOf(store, kind) {
  const [listed, index] = await Promise.all([
    store.list({ prefix: kind + '/' }).catch(() => ({ blobs: [] })),
    store.get('index/' + kind, { type: 'json' }).catch(() => null)
  ]);
  const keys = [...new Set(
    (listed.blobs || []).map(b => b.key)
      .concat(Array.isArray(index) ? index.map(id => kind + '/' + id) : [])
  )];
  const out = await Promise.all(keys.map(k =>
    store.get(k, { type: 'json' }).catch(() => null)));
  return out.filter(Boolean);
}

/* Two addresses, one function. They are separate paths because they
   are separate audiences, and because /rates/ must stay outside the
   edge function that guards /panel/* — a contractor has no panel
   session and never should. */
export const config = { path: ['/rates/api', '/pm/api'] };
