/* =====================================================================
   FlatOut Employees Panel — storage
   =====================================================================
   The only thing that touches stored data. The browser never reaches
   Netlify Blobs directly; it calls this function, and this function
   checks the signed session cookie on every single request.

   Why the session is checked here as well as at the edge: this
   function is routed at /panel/api/data, which the edge function
   covers today — but if that config is ever changed, this check still
   stands between the data and the internet. Protecting it in one place
   only is how an "internal" tool quietly becomes public.

   HOW THE DATA IS LAID OUT
   One blob per record, keyed by id:

     job/J-1001           one job
     customer/mere-harris one customer, and how to reach them
     document/D-xyz       one issued document, frozen as it was sent
     acceptance/J-1001    that the customer accepted their quote
     portal/J-1001        wrong-code count for the customer's page
     contractor/gecs      one contractor and their rate card
     template/estimate    one message template
     alert/<id>           one alert
     settings             alert preferences for both owners
     photo/<id>           an uploaded image

   One blob per record rather than one big blob of everything, so that
   two people editing two different jobs cannot overwrite each other.
   With a single "jobs" blob, whoever saved last would silently wipe the
   other's work — and that would happen exactly when you are both busy.
   ===================================================================== */

import { getStore } from '@netlify/blobs';
import { readSession, readCookie, SESSION_COOKIE, audOf, AUD_PANEL,
  b64url, parseReadKey, checkKey } from '../shared/session.js';
import { addToIndex, removeFromIndex, allKeys } from '../shared/store.js';
/* One reader for the whole store, shared with the nightly snapshot so
   the two can never drift apart. */
import { KINDS, loadAll, listSnapshots, SNAPSHOT_PREFIX } from '../shared/records.js';


const STORE = 'flatout-panel';

export default async (req) => {
  const who = await checkAuth(req);
  if (who instanceof Response) return who;

  /* Strong consistency on every read. Blobs defaults to eventual, which
     means a read can be served an older copy of a key that was just
     written: a contractor saved and read straight back still showed the
     old categories a second later, and a deleted record came back once
     before staying gone. Strong reads cost a little latency and remove
     a whole class of "it did not save" that is really "it did not read".
     Listing has no such option, which is why the index exists. */
  const store = getStore({ name: STORE, consistency: 'strong' });
  const url = new URL(req.url);

  try {
    if (req.method === 'GET') {
      const action = url.searchParams.get('action');
      if (action === 'photo') return servePhoto(store, url.searchParams.get('key'));
      if (action === 'load') return json(forRole(await loadAll(store), who));
      /* The nightly snapshots. Partner only: a snapshot is the whole
         business in one file, including the sign-in hashes, which is
         precisely what a staff session is not sent. */
      if (action === 'snapshots') {
        if (!PARTNER(who.role)) return json({ error: 'Partners only.' }, 403);
        const ids = await listSnapshots(store);
        const latest = await store.get('snapshot-latest', { type: 'json' }).catch(() => null);
        /* Counts only, so the list can be shown without shipping
           several megabytes of job records to draw a table. */
        return json({ snapshots: ids, latest });
      }
      if (action === 'snapshot') {
        if (!PARTNER(who.role)) return json({ error: 'Partners only.' }, 403);
        const id = url.searchParams.get('at') || '';
        if (!/^[0-9T-]{1,32}$/.test(id)) return json({ error: 'Bad snapshot.' }, 400);
        const snap = await store.get(SNAPSHOT_PREFIX + id, { type: 'json' }).catch(() => null);
        if (!snap) return json({ error: 'That snapshot is no longer kept.' }, 404);
        return json(snap);
      }
      return json({ error: 'Unknown action' }, 400);
    }

    if (req.method === 'POST') {
      /* A read-only sign-in writes nothing, full stop — refused before
         the body is even looked at, so there is no path through here
         that depends on getting a later check right.

         This is the whole protection. The reader role exists so an
         unattended 7:30am sync can read the books, and the reason its
         session may last thirty days instead of twelve hours is that
         it cannot change anything. Hiding buttons in the browser does
         not make that true; this line does. */
      if (READ_ONLY(who.role)) {
        return json({ error: 'This sign-in is read-only.' }, 403);
      }
      const body = await req.json();
      /* A staff session may save a job or a customer and nothing else.
         Hiding the Money tab in the browser never stopped anyone
         POSTing an expense or a rate card straight at this endpoint. */
      const refused = writeRefusedFor(body, who);
      if (refused) return json({ error: refused }, 403);
      /* A staff session was sent its jobs with the rates blanked, so
         what it sends back has zeros where the real figures were.
         Saved as-is that would wipe the locked prices off the job —
         a note typed on site would quietly destroy the quote. Their
         writes are merged onto the stored record instead, field by
         field, which is also what stops a payment or a commission
         being changed by anyone who edits the request on its way. */
      if (!PARTNER(who.role)) await mergeStaffWrites(store, body);
      switch (body.action) {
        case 'contractorLink': return json(await contractorLink(store, body, who));
        case 'put':   return json(await put(store, body));
        case 'putMany': return json(await putMany(store, body));
        case 'del':   return json(await del(store, body));
        case 'photo': return json(await savePhoto(store, body));
        case 'seed':  return json(await seed(store));
        default:      return json({ error: 'Unknown action' }, 400);
      }
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    // Never leak internals to the browser, but do log them for the
    // Netlify function log so a failure can actually be diagnosed.
    console.error('panel-data failed:', err);
    return json({ error: 'Storage error. Nothing was saved.' }, 500);
  }
};

/* ---------- auth -------------------------------------------------- */
/* The signed session cookie, checked here as well as at the edge.
   This function is routed at /panel/api/data, which the edge function
   already covers — but protecting data in one place only is how an
   internal tool quietly becomes public the day a path config changes.

   It used to check a shared username and password. It no longer can:
   those variables were deleted when the six-digit codes replaced them,
   and a function that 503s because a retired variable is gone is a
   panel that cannot save a single job. Same cookie as the edge, same
   secret, same failure mode when the secret is missing. */
async function checkAuth(req) {
  const secret = Deno_env('PANEL_SECRET');
  if (!secret || secret.length < 24) {
    return json({ error: 'The panel is not configured. Set PANEL_SECRET in Netlify and redeploy.' }, 503);
  }
  /* ---- a read-only key, for scheduled tasks --------------------
     Checked before the cookie. Only a GET is accepted, the key must
     belong to a login that is still active and still a reader, and
     the role handed back is 'reader' no matter what — so the POST
     branch refuses it even if every other check were wrong. A key
     that is present but bad is refused outright rather than falling
     through to the cookie, so a typo cannot ride on someone's
     browser session. */
  const authz = req.headers.get('authorization') || '';
  if (/^Bearer\s/i.test(authz)) {
    const parts = parseReadKey(authz);
    if (!parts || req.method !== 'GET') return json({ error: 'Bad key.' }, 401);
    const kstore = getStore({ name: STORE, consistency: 'strong' });
    const user = await kstore.get('user/' + parts.uid, { type: 'json' }).catch(() => null);
    const good = user && user.active !== false && user.role === 'reader' &&
      await checkKey(parts.secret, user.keyHash);
    if (!good) return json({ error: 'Bad key.' }, 401);
    await touchLastSeen(kstore, user).catch(() => {});
    return { uid: user.id, name: user.name, role: 'reader', viaKey: true };
  }

  const token = readCookie(req.headers.get('cookie') || '', SESSION_COOKIE);
  const session = token && await readSession(token, secret);
  if (!session) {
    /* No WWW-Authenticate: it would make the browser pop up a password
       box that nothing can answer any more. The panel's own code sees
       this and sends the person to /staff/ to enter their code. */
    return json({ error: 'signed-out' }, 401);
  }
  /* ---- which door the session came in by -------------------------
     An outsider's session is refused outright here, not narrowed to a
     smaller payload. A contractor and a property manager sign in at
     their own addresses and carry their own cookie; if one of those
     ever reached this function, something has gone wrong, and the
     answer to that is a closed door rather than a careful subtraction.

     This is the line that makes the separate surfaces worth having:
     the panel's default is "sees everything", and no outsider should
     be one role-check away from that default. */
  if (audOf(session) !== AUD_PANEL) {
    return json({ error: 'signed-out' }, 401);
  }
  /* ---- the session is checked against the stored user ------------
     The cookie is signed, so nobody can forge one. But it also CARRIES
     the role and the identity, and until now those were trusted for
     the cookie's whole life. That meant turning a login off, changing
     its role, or issuing a new code did nothing at all until the
     session expired on its own.

     At twelve hours that was a small window. At thirty days — which is
     what the accounts sync needs — it is a hole: a reader sign-in
     revoked in the morning would keep reading the books for a month.
     So the stored user is the authority, and the cookie is only proof
     of who to go and look up.

     Three ways a session stops being valid:
       the user record is gone      → signed out
       the login is turned off      → refused, and told why
       a new code has been issued   → signed out, because issuing one
                                      is how you end the old sessions

     The ROLE comes from the record too, never from the cookie, so a
     partner demoted to reader loses write access on their next
     request rather than at midnight. */
  const store = getStore({ name: STORE, consistency: 'strong' });
  const stored = session.uid
    ? await store.get('user/' + session.uid, { type: 'json' }).catch(() => null)
    : null;

  /* The bootstrap identity has no stored record by design — it exists
     only until the first real code is issued, and writing it a record
     would leave it in Settings forever. It is allowed through on the
     signature alone, and it cannot be minted again once any user has
     a code. */
  if (!stored) {
    if (session.uid === 'u-bootstrap') return session;
    return json({ error: 'signed-out' }, 401);
  }

  if (stored.active === false) {
    return json({ error: 'This sign-in has been turned off.' }, 403);
  }

  /* A code issued after this session was minted ends it. `codeSetAt`
     is written by issueCode, so "give them a new code" and "sign them
     out everywhere" are the same action, which is what someone
     reaching for the first actually wants. */
  const codeSetAt = Date.parse(stored.codeSetAt || '') || 0;
  const issuedAt = Number(session.iat) || 0;
  if (codeSetAt && issuedAt && codeSetAt > issuedAt) {
    return json({ error: 'signed-out' }, 401);
  }
  /* A session minted before this check existed carries no `iat`, so
     there is nothing to compare `codeSetAt` against. It is let
     through rather than ended, and that is safe for one specific
     reason: every session without an `iat` was issued under the old
     flat twelve-hour rule, so it expires on its own within half a day
     whatever happens here. Nothing long-lived can be grandfathered,
     because the thirty-day session did not exist until the same
     deploy that started stamping `iat`.

     The alternative — refusing them — would sign everyone out on
     deploy to close a twelve-hour window that then closes by itself.
     Not worth it. Reconsider this only if a session duration is ever
     lengthened again WITHOUT a new field to anchor it. */
  void issuedAt;

  await touchLastSeen(store, stored).catch(() => {});

  /* The record's role, not the cookie's. */
  return { uid: stored.id, name: stored.name, role: stored.role || 'partner' };
}

/* "Last seen" has to keep moving on reads, not only on sign-in, or the
   Users screen cannot tell a sync that ran at 7:30 this morning from
   one that stopped working three weeks ago — which with a thirty-day
   session is exactly the thing you need to know.

   Throttled to ten minutes, because every API read would otherwise be
   a blob write. Ten minutes is far finer than "did it run today". */
const LASTSEEN_EVERY_MS = 10 * 60 * 1000;

async function touchLastSeen(store, user) {
  const now = Date.now();
  const was = Date.parse(user.lastSeen || '') || 0;
  if (now - was < LASTSEEN_EVERY_MS) return;
  user.lastSeen = new Date(now).toISOString();
  await store.setJSON('user/' + user.id, user);
}

/* ---------- what a role may see and do ------------------------------
   The panel has had roles since the six-digit codes went in, but they
   only ever hid things in the browser: a staff login's nav bar had no
   Money tab while this endpoint still handed over every rate card,
   every expense and both partners' shares to anyone who asked it
   directly. That is not a role, it is a curtain.

   A staff member runs jobs. They need the customer, the address, the
   date, what the job consists of and what the customer is paying.
   They do not need what the contractor charges — from that and the
   price, the margin falls out, and that is the number least worth
   discussing on a job site. So the costs do not leave the server at
   all, and the price is computed here and sent instead. */
const PARTNER = r => r === 'partner';
/* A sign-in that may read the whole business and change none of it.
   Must match the `readOnly` flag on the role in panel/data.js. */
const READ_ONLY = r => r === 'reader';
/* Who is sent the unredacted payload. A reader sees what a partner
   sees — that is the point of it, since the accounts sync has to read
   costs and commission to do its job. */
const SEES_ALL = r => PARTNER(r) || READ_ONLY(r);
/* Must match MARGIN in panel/data.js. */
const HOUSE_MARGIN = 0.15;

function writeRefusedFor(body, who) {
  if (PARTNER(who.role)) return '';
  const kindOf = b => b.action === 'putMany'
    ? [...new Set((b.items || []).map(i => i.kind))]
    : [b.kind];
  /* enquiry: staff turn enquiries into jobs and dismiss the junk. */
  const allowed = ['job', 'customer', 'portal', 'alert', 'enquiry'];
  if (body.action === 'seed') return 'Only a partner can do that.';
  /* A contractor's link is a credential for someone outside the
     business. Minting one is a partner's job. */
  if (body.action === 'contractorLink') return 'Only a partner can do that.';
  if (body.action === 'del') return 'Only a partner can delete records.';
  if (body.action === 'photo') return '';
  const kinds = kindOf(body);
  const bad = kinds.filter(k => !allowed.includes(k));
  return bad.length ? `Your login cannot change ${bad.join(', ')}.` : '';
}

/* What a staff member may change on a job: the work and who it is
   for. Not the money, not the agreed prices, not who they are. */
async function mergeStaffWrites(store, body) {
  const items = body.action === 'putMany' ? (body.items || []) : [body];
  for (const it of items) {
    if (it.kind !== 'job' || !it.id || !it.value) continue;
    const stored = await store.get(`job/${it.id}`, { type: 'json' }).catch(() => null);
    it.value = await mergeJob(store, stored, it.value);
  }
}

async function mergeJob(store, stored, sent) {
  /* A job that does not exist yet is theirs to create whole: there are
     no agreed figures on it to protect. */
  if (!stored) return sent;

  const merged = { ...stored };
  /* Theirs to set. */
  /* `aftercare` is in here because the person who hears whether the
     flat got its bond back is as often the one who did the job as the
     one who priced it. It holds no money the business is owed. */
  ['cust', 'stage', 'status', 'statusReason', 'notes', 'log', 'visit',
   'owner', 'quoteSentAt', 'services', 'aftercare'].forEach(k => {
    if (sent[k] !== undefined) merged[k] = sent[k];
  });

  /* Sections: the SCOPE is theirs — which items, how many, the notes,
     the access ticks, the photos. The frozen rates are not, and the
     copy they were sent has zeros in place of them. Each line keeps
     the rate the job locked; a line they have newly added is frozen
     here from the rate card, at the rate it has today. */
  const sections = {};
  for (const [k, sec] of Object.entries(sent.sections || {})) {
    const was = (stored.sections || {})[k] || {};
    const frozen = {};
    for (const iid of Object.keys(sec.lines || {})) {
      if ((was.frozen || {})[iid]) { frozen[iid] = (was.frozen || {})[iid]; continue; }
      const c = sec.contractorId
        ? await store.get(`contractor/${sec.contractorId}`, { type: 'json' }).catch(() => null)
        : null;
      const card = c && (c.items || []).find(i => i.id === iid);
      if (card) {
        frozen[iid] = { id: card.id, name: card.name, unit: card.unit, type: card.type,
          rate: card.rate, section: card.section, us: !!c.isUs,
          cat: card.cat === 'labour' ? 'labour' : 'pass' };
      }
    }
    sections[k] = { ...was, ...sec, frozen };
  }
  merged.sections = sections;

  /* Standby and lost are reversible and cost nothing, so a crew may
     record either. Cancelling is not: it decides what of the deposit
     is kept and what each contractor is owed for standing down.
     Reopening a cancelled job is the same decision in reverse — it
     clears the stand-down fees a partner agreed — so the gate is on
     cancelled in both directions. */
  if ((sent.status === 'cancelled') !== (stored.status === 'cancelled')) {
    merged.status = stored.status;
    merged.statusReason = stored.statusReason;
  }
  /* The stand-down outcome and fee for each contractor live on the job
     orders, which are replaced from storage below, so they need no
     guard of their own. */

  /* Never theirs, whatever arrives in the request. */
  merged.payments = stored.payments || [];
  merged.commission = stored.commission;
  merged.pos = stored.pos || [];
  if (stored.settled) merged.settled = stored.settled; else delete merged.settled;
  delete merged.pricedTotal;
  return merged;
}

/* Strip the payload to what this role may have. A partner gets
   everything, unchanged. */
/* The hash of a contractor's link never leaves the server. It is not
   reversible, so this is not the thing standing between a leak and a
   working link — but the panel has no use for it either, and
   credential material that is never sent cannot be mishandled. */
function withoutLinkHashes(all) {
  if (!all.contractors) return all;
  return Object.assign({}, all, {
    contractors: all.contractors.map(c => {
      if (!c || !c.linkHash) return c;
      const { linkHash, ...rest } = c;
      return rest;
    })
  });
}

function forRole(all, who) {
  /* A reader is sent the same payload as a partner. It has to be: the
     accounts sync reconciles costs and commission, which is exactly
     what the staff payload strips out. What makes that safe is that
     the same role cannot write — see READ_ONLY in the POST branch. */
  if (SEES_ALL(who.role)) return withoutLinkHashes(all);

  const price = job => {
    /* The job's price worked out here, from the frozen rates, because
       the staff copy will not carry them. Mirrors customerPrice in
       panel/data.js: one-off lines at their own commission, the rest
       at the job's. */
    let base = 0, fixed = 0, markedCost = 0, markedPrice = 0;
    Object.values(job.sections || {}).forEach(sec => {
      Object.entries(sec.lines || {}).forEach(([iid, q]) => {
        const f = (sec.frozen || {})[iid];
        if (!f) return;
        const amount = (Number(q) || 0) * (Number(f.rate) || 0);
        if (f.oneoff) {
          const r = f.comm;
          if (typeof r === 'number' && isFinite(r) && r >= 0 && r <= 1) {
            markedCost += amount; markedPrice += Math.round(amount * (1 + r));
          } else fixed += amount;
        } else base += amount;
      });
    });
    /* A job with no commission set falls back to the house margin,
       exactly as jobCommission does in panel/data.js. Treating a
       missing value as zero here quietly undercharged: a $520 job
       came through to a staff screen as $520 instead of $598, which
       is the figure they would have quoted on site. */
    const r = job.commission;
    const comm = (typeof r === 'number' && isFinite(r) && r >= 0 && r <= 1) ? r : HOUSE_MARGIN;
    return Math.round(base * (1 + comm)) + fixed + markedPrice;
  };

  const jobs = (all.jobs || []).map(j => {
    const sections = {};
    Object.entries(j.sections || {}).forEach(([k, sec]) => {
      const frozen = {};
      Object.entries(sec.frozen || {}).forEach(([iid, f]) => {
        /* The name and the unit stay — they are what the work IS, and
           a crew needs to read them. The rate and the category go. */
        frozen[iid] = { id: f.id, name: f.name, unit: f.unit, section: f.section,
          rate: 0, oneoff: !!f.oneoff };
      });
      sections[k] = { ...sec, frozen, contractorId: sec.contractorId };
    });
    const out = {
      ...j,
      sections,
      pricedTotal: price(j),
      /* Job orders: who is coming and whether they said yes, without
         what they are being paid. */
      pos: (j.pos || []).map(p => ({ no: p.no, key: p.key, status: p.status,
        contractorId: p.contractorId, date: p.date, issuedAt: p.issuedAt })),
      payments: (j.payments || []).map(p => ({ on: p.on, amount: p.amount,
        method: p.method, refund: !!p.refund }))
    };
    /* Removed outright rather than zeroed: a zero would render as
       "Commission 0%" somewhere one day and read as the truth. */
    delete out.commission;
    return out;
  });

  return {
    jobs,
    customers: all.customers || [],
    /* Quote-form enquiries: a name, a phone and what they asked for —
       the same thing the staff member is about to type into a job. */
    enquiries: all.enquiries || [],
    /* Who they are and how to reach them. Not what they charge. */
    contractors: (all.contractors || []).map(c => ({
      id: c.id, name: c.name, services: c.services, contact: c.contact,
      phone: c.phone, email: c.email, items: [] })),
    documents: all.documents || [],
    acceptances: all.acceptances || [],
    portals: all.portals || [],
    templates: all.templates || [],
    alerts: all.alerts || [],
    /* Movements are drawings, floats and bank fees — the partners' own
       money and the business's balance. A staff session never sees
       them, for the same reason it never sees expenses. */
    expenses: [], trips: [], assets: [], movements: [],
    /* Agencies are a commercial relationship and properties carry
       access notes — where the key safe is, which gate. A staff
       session gets the access notes it needs on the job it is doing,
       from the job, not a directory of every address FlatOut has ever
       worked at. */
    agencies: [], properties: [], clients: [],
    hours: (all.hours || []).filter(h => h && h.who === who.name),
    users: (all.users || []).filter(u => u && u.id === who.uid)
      .map(u => ({ id: u.id, name: u.name, role: u.role, active: u.active })),
    settings: all.settings || {},
    /* Enough to print a document and address a customer. No bank
       details, no GST position, no rate policy. */
    business: (({ name, tradingName, phone, email, address, nzbn, terms,
      termsVersion, gstRegistered, pricesIncludeGst, logo }) =>
      ({ name, tradingName, phone, email, address, nzbn, terms, termsVersion,
         gstRegistered: gstOnNow(all.business), pricesIncludeGst, logo }))(all.business || {})
  };
}
function Deno_env(k) {
  // Works in both the Node and Deno function runtimes.
  return (typeof process !== 'undefined' && process.env && process.env[k]) ||
         (typeof Deno !== 'undefined' && Deno.env.get(k)) || '';
}

/* ---------- reads ------------------------------------------------- */
async function servePhoto(store, key) {
  if (!key || !key.startsWith('photo/')) return json({ error: 'Bad key' }, 400);
  const blob = await store.getWithMetadata(key, { type: 'arrayBuffer' });
  if (!blob) return json({ error: 'Not found' }, 404);
  return new Response(blob.data, {
    headers: {
      'content-type': blob.metadata?.contentType || 'image/jpeg',
      // Private, but safe to keep in the browser's own cache: the key is
      // unguessable and the request is still authenticated.
      'cache-control': 'private, max-age=86400'
    }
  });
}

/* ---------- writes ------------------------------------------------ */
/* ---------- the index, and why it exists ---------------------------
   Netlify Blobs reads a key you just wrote straight back, but LISTING
   is only eventually consistent — a new key can take the better part
   of a minute to show up under store.list(). loadAll enumerated every
   record with list(), so anything newly created was missing from the
   next load: save a job and reload, and it was not there; wait, reload
   again, and it was. Measured on the live site, a new record was still
   invisible to list 21 seconds after the write returned ok.

   Worse than the confusion, it corrupted data. Issuing a document
   reads the highest number already used; a reload in that window
   loaded a document set with the newest one missing, so the next
   document reused its number. That is how three different estimates
   ended up numbered EST-0010.

   So each kind keeps its own index of ids at index/<kind>, written
   with the record. Reads take the union of the index and list(): the
   index makes a new record visible at once, and list still heals the
   index if a write of it is ever lost. Neither source alone is
   trusted, which is what makes it safe. */
/* ---------- the contractor's link -----------------------------------
   A cleaner will not keep a password, will not reset one, and the
   first time they are asked to is the last time they update their
   rates. So the link itself is the credential, the way a customer's
   job page is.

   The token is 32 random bytes, which is not guessable. Only its hash
   is stored, so a leaked blob does not hand out working links. The
   token is returned exactly once, when it is minted: there is no
   "show me the link again", because issuing a new one is both how you
   recover a lost link and how you revoke an old one, and having one
   action do both means there is no way to revoke and forget. */
const LINK_PREFIX = 'clink/';

async function linkHash(token) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return b64url(bytes);
}

async function contractorLink(store, { id, revoke }, who) {
  const c = await store.get('contractor/' + id, { type: 'json' }).catch(() => null);
  if (!c) return { error: 'That contractor no longer exists.' };

  /* The old link stops working either way: revoking removes it, and
     issuing replaces it. One of those is not a special case of the
     other by accident — it is the point. */
  if (c.linkHash) await store.delete(LINK_PREFIX + c.linkHash).catch(() => {});

  if (revoke) {
    delete c.linkHash;
    delete c.link;
    await store.setJSON('contractor/' + id, c);
    return { revoked: true };
  }

  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await linkHash(token);
  const issuedAt = new Date().toISOString();

  /* Stored under the hash so a visit is one lookup rather than a scan
     of every contractor. The record holds the hash too, so issuing
     again can clean up the one it replaces. */
  await store.setJSON(LINK_PREFIX + hash, { contractorId: id, issuedAt });
  c.linkHash = hash;
  c.link = { issuedAt, by: who.name };
  await store.setJSON('contractor/' + id, c);

  return { url: '/rates/#' + token, issuedAt };
}

async function put(store, { kind, id, value }) {
  if (kind === 'settings' || kind === 'business') {
    await store.setJSON(kind, value);
    return { ok: true };
  }
  if (!KINDS.includes(kind)) return { error: 'Unknown kind' };
  if (!id || /[^A-Za-z0-9._-]/.test(id)) return { error: 'Bad id' };
  await store.setJSON(`${kind}/${id}`, value);
  /* After the record, never before: an id in the index whose record is
     missing would read as a record that vanished. This way round the
     worst case is a record that takes the old path to becoming
     visible, which is what used to happen to all of them. */
  await addToIndex(store, kind, [id]);
  return { ok: true };
}

/* One action in the panel — issuing a document, recording a payment —
   touches several records at once. Sent one at a time, each is its own
   round trip to this function, and the panel sat there for seconds.
   They go together now and are written in parallel. If any one of them
   fails the whole batch is reported as failed, so the panel keeps all
   of them queued and retries: writing the same record twice is
   harmless, losing one is not. */
async function putMany(store, { items }) {
  if (!Array.isArray(items) || !items.length) return { error: 'Nothing to save' };
  if (items.length > 50) return { error: 'Too many records in one save' };
  /* The records in parallel, then one index write per kind. Letting
     each put update the index would have them read-modify-write the
     same key at the same time and lose each other's ids. */
  const results = await Promise.all(items.map(it => putRecordOnly(store, it)
    .catch(e => ({ error: String(e) }))));
  const bad = results.find(r => r && r.error);
  if (bad) return { error: bad.error };

  const byKind = {};
  items.forEach(it => {
    if (it.kind === 'settings' || it.kind === 'business') return;
    (byKind[it.kind] = byKind[it.kind] || []).push(it.id);
  });
  for (const [kind, ids] of Object.entries(byKind)) await addToIndex(store, kind, ids);

  return { ok: true, saved: items.length };
}

/* The record without touching the index — putMany does the index once
   per kind afterwards. */
async function putRecordOnly(store, { kind, id, value }) {
  if (kind === 'settings' || kind === 'business') {
    await store.setJSON(kind, value);
    return { ok: true };
  }
  if (!KINDS.includes(kind)) return { error: 'Unknown kind' };
  if (!id || /[^A-Za-z0-9._-]/.test(id)) return { error: 'Bad id' };
  await store.setJSON(`${kind}/${id}`, value);
  return { ok: true };
}

async function del(store, { kind, id }) {
  if (!KINDS.includes(kind)) return { error: 'Unknown kind' };
  if (!id || /[^A-Za-z0-9._-]/.test(id)) return { error: 'Bad id' };
  await store.delete(`${kind}/${id}`);
  /* Out of the index too, or the next load keeps asking for a record
     that is gone. A miss is harmless — loadAll drops the nulls — but
     it is a read per load, forever. */
  await removeFromIndex(store, kind, id);
  return { ok: true };
}

async function savePhoto(store, { dataUrl }) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUrl || '');
  if (!m) return { error: 'Only jpeg, png or webp images' };
  const [, contentType, b64] = m;
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  // The panel downscales before upload, so anything large here is a bug
  // or an attempt to fill the store.
  if (bytes.length > 3_000_000) return { error: 'Image too large' };
  const key = 'photo/' + crypto.randomUUID();
  await store.set(key, bytes, { metadata: { contentType } });
  return { ok: true, key };
}

/* ---------- first run --------------------------------------------- */
/* Writes the starting contractors and message templates, once, if the
   store is empty. Rate cards are left EMPTY on purpose — Dan enters the
   real agreed prices. No sample jobs and no sample customers: from here
   on everything in the panel is real. */
async function seed(store) {
  /* The index as well as the list. A stale list on a store that was
     seeded a moment ago would read as empty and seed it again, writing
     the starting contractors over the real ones — the one place where
     a stale list could destroy data rather than just hide it. */
  const keys = await allKeys(store, 'contractor');
  if (keys.length) return { ok: true, seeded: false };

  const contractors = [
    ['gecs', 'GECS', 'Mike', ['cleaning'], '14 days'],
    ['junkman', 'Junkman', 'Glen', ['rubbish'], 'On completion (on site)'],
    ['general-junk', 'General Junk', '', ['rubbish'], 'On completion (on site)'],
    ['happy-helpers', 'Happy Helpers', '', ['moving', 'cleaning'], '14 days'],
    ['storage2u', 'Storage2U', 'Nick', ['storage'], '1 month'],
    ['complete-clean', 'Complete Clean', 'Joy', ['cleaning'], '14 days']
  ];
  for (const [id, name, contact, services, terms] of contractors) {
    await store.setJSON(`contractor/${id}`, {
      id, name, contact, phone: '', email: '', terms, insurance: '',
      services, strikes: 0, hist: { sent: 0, acc: 0, dec: 0, sil: 0, hrs: 0 },
      items: []
    });
  }

  const templates = [
    ['visit', 'Site visit confirmation', 'Your FlatOut walk-through',
      "Hi {first name}, it's {sender} from FlatOut. Confirming your walk-through at {address} on {visit}. It takes about 20 minutes. Reply here if that time doesn't suit."],
    ['estimate', 'Estimate ready', 'Your FlatOut estimate',
      "Hi {first name}, your FlatOut estimate for {address} is ready: {price} all-in. Accept it in your customer portal and we'll confirm the details with our contractors, then send your formal quote."],
    ['payment', 'Payment reminder', 'Payment due for your move-out',
      "Hi {first name}, a reminder that the {payment} of {amount} for your move-out at {address} is due {due date}. You can pay through your customer portal. If it hasn't come through by then, the job can't go ahead."],
    ['daybefore', 'Day-before reminder', 'Your FlatOut job is tomorrow',
      "Hi {first name}, your FlatOut job at {address} is tomorrow ({job date}). Booked: {services}. Please make sure power and water are on and someone can let the contractors in. Questions? Text 027 408 6895."],
    ['review', 'Job complete + review', 'All done, thanks from FlatOut',
      "Hi {first name}, your move-out at {address} is all done. Thanks for using FlatOut. If you've got a minute, an honest Google review helps other students find us: [review link]"]
  ];
  for (const [id, name, subject, body] of templates) {
    await store.setJSON(`template/${id}`, { id, name, subject, body });
  }

  await store.setJSON('settings', {
    'Daniel Bell': { types: { accept: true, pay: true, decline: true, silent: true, done: true, caccept: false }, mineOnly: false },
    'Rocky Lin': { types: { accept: true, pay: true, decline: true, silent: true, done: false, caccept: false }, mineOnly: false }
  });

  return { ok: true, seeded: true };
}

/* ---------- helpers ----------------------------------------------- */
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });
}

/* Deliberately under /panel/ so the edge-function password gate that
   already covers /panel/* covers the data API too — one rule, nothing
   to forget. The check inside this file stays as a second lock. */
export const config = { path: '/panel/api/data' };

/* GST from its start date, worked out in New Zealand time. Mirrors
   gstOnNow() in panel/data.js: the stored tick, and today on or after
   "Registered from" when one is set. */
const gstOnNow = b => !!(b && b.gstRegistered) && (!b.gstRegisteredFrom ||
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date()) >= b.gstRegisteredFrom);
