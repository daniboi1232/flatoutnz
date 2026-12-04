/* =====================================================================
   Quote-form enquiries, in
   =====================================================================
   The quote and landlord forms post to Google Apps Script, which writes
   the Google Sheet and emails admin@. The script then posts the same
   row here, so the enquiry shows up in the panel under "New enquiries"
   without anyone pasting it in — and the morning scheduled task can
   see it through the read-only key.

   Only the form script can post: it sends ENQUIRY_SECRET in a header.
   Nothing here reads data back, so a leaked secret could add a fake
   enquiry and nothing more.

   SETUP (once):
     Netlify > Site configuration > Environment variables
       ENQUIRY_SECRET   a long random string, 32+ characters
     Apps Script > Project Settings > Script properties
       PANEL_ENQUIRY_KEY   the same string
   ===================================================================== */

import { getStore } from '@netlify/blobs';
import { addToIndex } from '../shared/store.js';

const STORE = 'flatout-panel';

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const secret = Deno_env('ENQUIRY_SECRET');
  if (!secret || secret.length < 24) return json({ error: 'Not configured.' }, 503);
  if (!same(req.headers.get('x-flatout-key') || '', secret)) {
    return json({ error: 'Refused.' }, 401);
  }

  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad body.' }, 400); }

  const kind = body.kind === 'landlord' ? 'landlord' : 'tenant';
  const ref = String(body.ref || '').trim();
  if (!/^[A-Za-z0-9-]{4,40}$/.test(ref)) return json({ error: 'Bad reference.' }, 400);
  if (!Array.isArray(body.row) || body.row.length < 6 || body.row.length > 30) {
    return json({ error: 'Bad row.' }, 400);
  }
  /* The row as text, cell by cell — tabs and line breaks out, so it
     reads back exactly like a row copied out of the sheet. */
  const row = body.row.map(c => String(c == null ? '' : c)
    .replace(/[\t\r\n]+/g, ' ').trim().slice(0, 2000));

  const store = getStore({ name: STORE, consistency: 'strong' });
  const existing = await store.get('enquiry/' + ref, { type: 'json' }).catch(() => null);
  /* The same reference twice (a resubmit) keeps the first arrival time
     and whether it was dismissed, and takes the newer details. */
  const record = {
    id: ref, kind, row,
    receivedAt: (existing && existing.receivedAt) || new Date().toISOString(),
    dismissed: !!(existing && existing.dismissed)
  };
  await store.setJSON('enquiry/' + ref, record);
  await addToIndex(store, 'enquiry', [ref]);
  return json({ ok: true });
};

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });
}

function Deno_env(k) {
  // Works in both the Node and Deno function runtimes.
  return (typeof process !== 'undefined' && process.env && process.env[k]) ||
         (typeof Deno !== 'undefined' && Deno.env.get(k)) || '';
}

export const config = { path: '/api/enquiry' };
