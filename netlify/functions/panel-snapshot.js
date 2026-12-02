/* =====================================================================
   The nightly snapshot
   =====================================================================
   Everything FlatOut knows — every job, every customer, every figure
   the Money page is built from — lives in one Netlify Blobs store and
   nowhere else. There is a "Download a backup" button, which means
   the business is backed up exactly as often as somebody remembers to
   press it. On a quiet Tuesday in March nobody will.

   So this runs on its own, once a night, and keeps a dated copy of
   the whole store under snapshot/<date>, pruned to the last 30.

   WHAT THIS DOES AND DOES NOT PROTECT AGAINST
   -------------------------------------------
   It protects against the failure that actually happens: a record
   deleted by mistake, a restore that went wrong, a bad edit nobody
   noticed for a week. Yesterday is always there to go back to.

   It does NOT protect against losing the Netlify account or the store
   itself, because the snapshot lives in that same store. A genuinely
   off-site copy needs somewhere Dan owns, and this function cannot
   create that for him. The panel says so rather than letting a green
   tick imply a safety that isn't there.
   ===================================================================== */

import { getStore } from '@netlify/blobs';
import { loadAll, listSnapshots, SNAPSHOT_PREFIX } from '../shared/records.js';

const STORE = 'flatout-panel';
const KEEP = 30;

/* The same shape the Download a backup button produces, so a snapshot
   and a downloaded file are the same kind of thing and restore through
   the same code. Version 4 — see backup() in panel/data.js. */
export function snapshotOf(all, at) {
  return {
    format: 'flatout-panel-backup',
    version: 4,
    takenAt: at,
    takenBy: 'nightly snapshot',
    counts: {
      jobs: (all.jobs || []).length, customers: (all.customers || []).length,
      contractors: (all.contractors || []).length,
      documents: (all.documents || []).length,
      expenses: (all.expenses || []).length, trips: (all.trips || []).length,
      assets: (all.assets || []).length, hours: (all.hours || []).length,
      movements: (all.movements || []).length,
      agencies: (all.agencies || []).length,
      properties: (all.properties || []).length,
      clients: (all.clients || []).length,
      users: (all.users || []).length
    },
    jobs: all.jobs || [], customers: all.customers || [],
    contractors: all.contractors || [], documents: all.documents || [],
    acceptances: all.acceptances || [], portals: all.portals || [],
    templates: all.templates || [], alerts: all.alerts || [],
    expenses: all.expenses || [], trips: all.trips || [],
    assets: all.assets || [], hours: all.hours || [],
    movements: all.movements || [],
    agencies: all.agencies || [], properties: all.properties || [],
    clients: all.clients || [],
    users: all.users || [],
    settings: all.settings || null, business: all.business || null
  };
}

/* Which snapshots to drop, oldest first. Separated out because the
   one thing a backup system must never do is delete the wrong file,
   and this is the only part of it worth testing on its own. */
export function toPrune(ids, keep = KEEP) {
  const sorted = [...ids].sort();           // ISO dates sort as dates
  return sorted.length <= keep ? [] : sorted.slice(0, sorted.length - keep);
}

/* The name a snapshot is filed under, in Christchurch time.

   Netlify runs this in UTC, and the schedule is 14:10 UTC, which is
   after midnight in New Zealand. Naming it from the UTC day would
   file every snapshot under yesterday — the same mistake that once
   printed an acceptance date a day early on a customer's invoice.
   en-CA gives YYYY-MM-DD, which is the only reason it is used here. */
export function snapshotId(when) {
  const nz = o => when.toLocaleString('en-CA',
    Object.assign({ timeZone: 'Pacific/Auckland' }, o));
  const day = nz({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const time = nz({ hour: '2-digit', minute: '2-digit', hour12: false });
  return day + 'T' + time.replace(/\D/g, '');
}

/* The day part of a snapshot id, for showing and for sorting. A plain
   substring is safe here precisely because the id was built above in
   local time — unlike a timestamp, which has to be parsed. */
export const snapshotDay = id => String(id || '').split('T')[0];

export async function takeSnapshot(store, now = new Date()) {
  const all = await loadAll(store);

  /* A store that reads back empty is far more likely to be a failed
     read than a business with no jobs in it, and writing that over
     yesterday's good copy would be the backup system doing the damage
     it exists to prevent. So an empty read is refused. */
  const records = (all.jobs || []).length + (all.customers || []).length +
    (all.contractors || []).length;
  if (!records) {
    return { skipped: 'nothing to snapshot', records: 0 };
  }

  const at = now.toISOString();
  const id = snapshotId(now);
  await store.setJSON(SNAPSHOT_PREFIX + id, snapshotOf(all, at));

  const ids = [...new Set((await listSnapshots(store)).concat(id))];
  await store.setJSON('index/snapshot', ids);

  const drop = toPrune(ids);
  for (const old of drop) {
    await store.delete(SNAPSHOT_PREFIX + old).catch(() => {});
  }
  if (drop.length) {
    await store.setJSON('index/snapshot', ids.filter(x => !drop.includes(x)));
  }

  await store.setJSON('snapshot-latest', {
    id, at, counts: snapshotOf(all, at).counts, kept: ids.length - drop.length
  });

  return { id, at, records, pruned: drop.length, kept: ids.length - drop.length };
}

/* Netlify's scheduler posts a body carrying the next run time. A
   scheduled function's URL is still a URL, so without this anyone who
   guessed it could make the site read its entire store and write a
   copy, over and over. Nothing leaks either way — the response says
   only how many records there were — but work nobody asked for is
   still work nobody asked for. */
export async function isScheduled(req) {
  if (!req || req.method !== 'POST') return false;
  const body = await req.json().catch(() => null);
  return !!(body && body.next_run);
}

export default async (req) => {
  if (!(await isScheduled(req))) {
    return new Response('Not found', { status: 404 });
  }
  const store = getStore({ name: STORE, consistency: 'strong' });
  try {
    const r = await takeSnapshot(store);
    return new Response(JSON.stringify(r), {
      headers: { 'content-type': 'application/json' }
    });
  } catch (err) {
    /* A failed snapshot has to be loud. Returning 500 is what makes it
       show up in Netlify's function log as a failure rather than as a
       successful run that happened to do nothing. */
    return new Response(JSON.stringify({ error: String(err && err.message || err) }),
      { status: 500, headers: { 'content-type': 'application/json' } });
  }
};

/* 14:10 UTC is 3:10am in Christchurch over the move-out season (NZDT)
   and 2:10am over the winter (NZST), so it never lands in the middle
   of a working day. Ten past rather than on the hour, because that is
   when every other scheduled job in the world runs. */
export const config = { schedule: '10 14 * * *' };
