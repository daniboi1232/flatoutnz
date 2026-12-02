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
    if (action === 'contractorAnswer') {
      const who = await contractorFromToken(store, body.token);
      if (!who) return json({ error: 'That link is no longer valid.' }, 401);
      return json(await contractorAnswer(store, who, body));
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
    if (action === 'pmRequest') {
      const who = await pmFromCookie(store, req, secret);
      if (who instanceof Response) return who;
      return json(await pmRequest(store, who, body));
    }
    if (action === 'pmAccept') {
      const who = await pmFromCookie(store, req, secret);
      if (who instanceof Response) return who;
      return json(await pmAccept(store, who, body));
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
        /* The panel calls a job order waiting for an answer
           "awaiting"; outside it is "sent", because that is what it is
           from their side. One word each way, mapped here, so the page
           never has to know both. */
        status: (po.status || 'awaiting') === 'awaiting' ? 'sent' : po.status,
        answeredAt: po.answeredAt || '',
        reason: po.status === 'declined' ? (po.reason || '') : '',
        sentAt: po.sentAt || po.issued || '',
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

/* Answering a job order.

   This one is NOT a proposal, and the difference is the point. A rate
   is FlatOut's cost and only Dan may move it; whether a contractor
   takes Saturday's work is theirs alone, and making Dan approve their
   own answer would mean the panel showed "sent" while the cleaner had
   already said no.

   So it writes straight to the job order — but only to one of theirs,
   and only while it is still waiting for an answer. An order already
   accepted, declined, superseded or finished is closed: re-answering
   it would rewrite a day that has already happened. */
async function contractorAnswer(store, c, body) {
  const no = String(body.po || '');
  const yes = body.answer === 'accept';
  if (!yes && body.answer !== 'decline') return { error: 'Accept it or decline it.' };

  const jobs = await allOf(store, 'job');
  let job = null, po = null;
  for (const j of jobs) {
    const found = (j && j.pos || []).find(x => x && x.no === no);
    if (!found) continue;
    /* Theirs is decided by the section the order belongs to, not by
       anything in the form. */
    const sec = (j.sections || {})[found.key];
    if (!sec || sec.contractorId !== c.id) continue;
    job = j; po = found; break;
  }
  if (!po) return { error: 'That job order is not one of yours.' };
  if (job.status === 'cancelled') return { error: 'That job has been cancelled.' };
  if ((po.status || 'awaiting') !== 'awaiting') {
    return { error: 'That one has already been answered. Ring us if it needs changing.' };
  }

  const now = new Date().toISOString();
  po.status = yes ? 'accepted' : 'declined';
  po.answeredAt = now;
  /* How it was answered, so the panel can tell an answer the
     contractor gave from one Dan ticked on their behalf. */
  po.answeredHow = 'link';
  if (!yes) {
    po.reason = String(body.reason || '').trim().slice(0, 300)
      || 'No reason given';
  }
  job.log = Array.isArray(job.log) ? job.log : [];
  job.log.push(`${c.name} ${yes ? 'accepted' : 'declined'} ${po.no} on their own link`
    + (yes ? '' : ': ' + po.reason));
  await store.setJSON('job/' + job.id, job);
  await addToIndexSafely(store, 'job', job.id);
  return { ok: true, status: po.status };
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
  /* When their public liability cover runs out. A proposal like
     everything else, because a contractor who could set this field
     themselves could clear a warning without renewing anything. Only a
     plain date is taken; blanking it is allowed, since a certificate
     can genuinely lapse. */
  if (d.insurance !== undefined) {
    const raw = String(d.insurance).trim();
    if (!raw) details.insurance = '';
    else if (/^\d{4}-\d\d-\d\d$/.test(raw)) details.insurance = raw;
  }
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
  const [props, jobs, agencies, docs, accepts] = await Promise.all([
    allOf(store, 'property'), allOf(store, 'job'),
    allOf(store, 'agency'), allOf(store, 'document'),
    allOf(store, 'acceptance')
  ]);
  const acceptedJobs = new Set(accepts.filter(a => a && a.jobId).map(a => a.jobId));
  const today = new Date().toISOString().slice(0, 10);

  const agency = agencies.find(a => a && a.id === client.agencyId) || null;
  const mine = props.filter(p => p && p.agencyId === client.agencyId);
  const byId = new Map(mine.map(p => [p.id, p]));

  const rows = [];
  for (const j of jobs) {
    if (!j || !byId.has(j.propertyId)) continue;
    const p = byId.get(j.propertyId);
    const care = j.aftercare || {};
    /* The quote they are being asked to approve, if there is one. It
       is the newest live quote on the job; an expired one is still
       shown, because "that one has run out" is more use to them than
       no quote at all. */
    let quote = null;
    for (const d of docs) {
      if (!d || d.jobId !== j.id || d.type !== 'quote') continue;
      if (d.status === 'voided' || d.orphanedFrom) continue;
      if (!quote || String(d.issuedAt) > String(quote.issuedAt)) quote = d;
    }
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
        .map(d => ({ no: d.no, type: d.type, on: d.issuedAt || '', total: d.total })),
      quote: quote ? {
        no: quote.no,
        total: round2(Number(quote.total) || 0),
        validUntil: quote.validUntil || '',
        expired: !!(quote.validUntil && quote.validUntil < today),
        accepted: acceptedJobs.has(j.id)
      } : null,
      /* Set only where pressing the button would actually work, so the
         page never offers an approval the server will refuse. */
      canApprove: !!(quote && !acceptedJobs.has(j.id) && j.status === 'active'
        && !(quote.validUntil && quote.validUntil < today))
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

/* ---------- an agency asking for a job ------------------------------
   This writes into Dan's pipeline from outside, so it writes as little
   as possible: a REQUEST at stage zero, with who asked and what they
   want. No price, no job order, no contractor. Dan scopes and quotes
   it the way he would any other job.

   The property is the agency's own, checked here rather than taken on
   trust from the request, so one agency cannot book work at another's
   address by changing a value in the form. */
async function pmRequest(store, client, body) {
  const propertyId = String(body.propertyId || '');
  const p = await store.get('property/' + propertyId, { type: 'json' }).catch(() => null);
  if (!p || p.agencyId !== client.agencyId) {
    return { error: 'That is not one of your properties.' };
  }

  const when = /^\d{4}-\d\d-\d\d$/.test(String(body.on || '')) ? String(body.on) : '';
  if (!when) return { error: 'Which day do you need it?' };

  const services = (Array.isArray(body.services) ? body.services : [])
    .filter(k => SERVICE_KEYS.includes(k));
  if (!services.length) return { error: 'What do you need doing?' };

  /* Ids are minted the same way the panel does, so a requested job
     sits in the same sequence as every other one. */
  const jobs = await allOf(store, 'job');
  const highest = jobs.reduce((n, j) => {
    const m = /^J-(\d+)$/.exec(String(j && j.id || ''));
    return m ? Math.max(n, Number(m[1])) : n;
  }, 1000);
  const id = 'J-' + (highest + 1);
  const now = new Date().toISOString();

  const job = {
    id, stage: 0, status: 'active', owner: '',
    propertyId: p.id,
    cust: {
      /* The tenant if they gave one, otherwise the agency: somebody
         has to be the person on the day. */
      name: String(body.tenant || '').trim().slice(0, 120) || client.name,
      address: p.address + (p.suburb ? ', ' + p.suburb : ''),
      phone: String(body.phone || '').trim().slice(0, 40),
      email: String(body.email || '').trim().slice(0, 160),
      contact: 'Email', moveDate: when
    },
    sections: {},
    pos: [], payments: [], notes: [],
    /* Who asked, so the quote goes back to the right person and the
       panel can say this did not come in through the website. */
    requestedBy: { clientId: client.id, name: client.name,
      agencyId: client.agencyId, at: now },
    log: [`Requested by ${client.name} through the property manager portal`]
  };
  if (String(body.note || '').trim()) {
    job.notes.push({ at: now, by: client.name,
      text: String(body.note).trim().slice(0, 1000) });
  }
  /* What they want, recorded as a request rather than as a scope: a
     scope carries prices and contractors, and neither is theirs to
     set. */
  job.requested = { services, standing: !!body.standing };

  await store.setJSON('job/' + id, job);
  await addToIndexSafely(store, 'job', id);
  return { ok: true, jobId: id };
}

/* An agency approving a quote. The same record the customer's own
   page writes, with one difference that is the whole point of it:
   the NAME of the person who approved it. When an agency disputes a
   charge six weeks later, the answer is a name and a date rather
   than a recollection. */
async function pmAccept(store, client, body) {
  const jobId = String(body.jobId || '');
  const job = await store.get('job/' + jobId, { type: 'json' }).catch(() => null);
  if (!job) return { error: 'That job no longer exists.' };

  const p = job.propertyId
    ? await store.get('property/' + job.propertyId, { type: 'json' }).catch(() => null)
    : null;
  if (!p || p.agencyId !== client.agencyId) {
    return { error: 'That is not one of your properties.' };
  }
  if (job.status !== 'active') return { error: 'This job is not open.' };

  const docs = await allOf(store, 'document');
  let quote = null;
  for (const d of docs) {
    if (d && d.jobId === job.id && d.type === 'quote' && d.status !== 'voided') {
      if (!quote || String(d.issuedAt) > String(quote.issuedAt)) quote = d;
    }
  }
  if (!quote) return { error: 'There is no quote to approve yet.' };
  const today = new Date().toISOString().slice(0, 10);
  if (quote.validUntil && quote.validUntil < today) {
    return { error: 'That quote has expired. Ask FlatOut for a fresh one.' };
  }

  const existing = await store.get('acceptance/' + job.id, { type: 'json' }).catch(() => null);
  if (existing) return { ok: true, already: true };

  const business = await store.get('business', { type: 'json' }).catch(() => null);
  await store.setJSON('acceptance/' + job.id, {
    jobId: job.id,
    at: new Date().toISOString(),
    how: 'portal',
    quoteNo: quote.no,
    termsVersion: (business && business.termsVersion) || '1.0',
    /* The difference from a customer accepting: a person, not just an
       agency. */
    byName: client.name,
    byTitle: client.title || '',
    byClientId: client.id
  });
  await addToIndexSafely(store, 'acceptance', job.id);
  return { ok: true, quoteNo: quote.no };
}

/* =====================================================================
   shared
   ===================================================================== */

/* The index the rest of the store keeps so a record written a moment
   ago is visible before list() catches up. Written defensively: a
   failure here must not lose the record itself, which is already
   saved by the time this runs. */
async function addToIndexSafely(store, kind, id) {
  try {
    const key = 'index/' + kind;
    const now = await store.get(key, { type: 'json' }).catch(() => null);
    const list = Array.isArray(now) ? now : [];
    if (!list.includes(id)) await store.setJSON(key, list.concat(id));
  } catch { /* the record is saved; list() will find it */ }
}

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
