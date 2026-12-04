/* =====================================================================
   Every record the panel stores, in one place
   =====================================================================
   This was inside panel-data.js, which was fine while the panel was
   the only thing that needed to read the whole store. The nightly
   snapshot needs exactly the same reading — the same kinds, the same
   index-plus-list union, the same repair of a portal gate's missing
   job id — and a snapshot that reads the store even slightly
   differently from the panel is a snapshot that restores to something
   slightly different from what was there.

   So there is one reader, and both callers use it.
   ===================================================================== */

import { allKeys } from './store.js';

export const KINDS = ['job', 'contractor', 'customer', 'document', 'acceptance',
  'portal', 'template', 'alert', 'expense', 'trip', 'asset', 'hours', 'user',
  'movement', 'agency', 'property', 'client', 'enquiry'];

export const PLURAL = {
  job: 'jobs', contractor: 'contractors', customer: 'customers',
  document: 'documents', acceptance: 'acceptances', portal: 'portals',
  template: 'templates', alert: 'alerts', expense: 'expenses',
  trip: 'trips', asset: 'assets', hours: 'hours', user: 'users',
  /* Money in and out of the bank that is neither a customer nor a
     contractor: a partner drawing their share, a float transferred
     out to spend, money handed back, a bank fee. Without these the
     panel's idea of the balance drifts from the bank and nothing
     explains why. */
  movement: 'movements',
  /* An address that outlives its tenants, and who manages it. A job
     has always carried its address as a string, which works for a
     student moving out once and fails for a flat that comes back every
     twelve months with the same oven and the same key safe. */
  agency: 'agencies', property: 'properties',
  /* A named person at a property management agency, who signs in to
     their own portfolio. Their own kind rather than a panel user, so
     an outsider never appears in the list where the partners reason
     about who can see the money. */
  client: 'clients',
  /* A quote-form submission, posted here by the form's Apps Script at
     the same moment it is written to the Google Sheet. Kept as the
     sheet row, so the panel's paste-a-row reader turns it into a job. */
  enquiry: 'enquiries'
};

export async function loadAll(store) {
  const out = { jobs: [], contractors: [], customers: [], documents: [],
    acceptances: [], portals: [], templates: [], alerts: [], expenses: [],
    trips: [], assets: [], hours: [], movements: [], agencies: [],
    properties: [], clients: [], users: [], enquiries: [], settings: null, business: null };

  for (const kind of KINDS) {
    /* Both sources, unioned. The index carries what was written in the
       last minute, which list() cannot see yet; list carries anything
       the index missed. A record present in neither does not exist. */
    const keys = await allKeys(store, kind);
    const records = await Promise.all(
      keys.map(async k => {
        const rec = await store.get(k, { type: 'json' }).catch(() => null);
        if (!rec || typeof rec !== 'object') return rec;
        /* A portal gate is written by the customer-facing function as
           bare state — tries, openedAt — with the job id only in its
           key. The panel looks it up by jobId, found nothing, and so
           told Dan "Not opened yet" about every customer who had ever
           opened their link. The key is the id; put it back on. */
        if (kind === 'portal' && !rec.jobId) rec.jobId = k.slice(kind.length + 1);
        return rec;
      })
    );
    out[PLURAL[kind]] = records.filter(Boolean);
  }

  out.settings = await store.get('settings', { type: 'json' }).catch(() => null);
  out.business = await store.get('business', { type: 'json' }).catch(() => null);
  return out;
}

/* ---------- the nightly snapshots -----------------------------------
   Kept under their own prefix rather than as a KIND, so loadAll never
   hands the panel thirty copies of itself. Read through the same
   index-plus-list union as everything else, for the same reason:
   list() cannot see a snapshot taken a minute ago. */
export const SNAPSHOT_PREFIX = 'snapshot/';

export async function listSnapshots(store) {
  const listed = await store.list({ prefix: SNAPSHOT_PREFIX }).catch(() => ({ blobs: [] }));
  const index = await store.get('index/snapshot', { type: 'json' }).catch(() => null);
  const ids = [...new Set(
    (listed.blobs || []).map(b => b.key.slice(SNAPSHOT_PREFIX.length))
      .concat(Array.isArray(index) ? index : [])
  )].filter(Boolean);
  return ids.sort().reverse();
}

