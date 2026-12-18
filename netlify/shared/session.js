/* =====================================================================
   Panel sessions — signing, verifying, and the code hash.
   =====================================================================
   Shared by the edge function (which only verifies) and the login
   function (which issues). Written against Web Crypto so the same file
   runs in Deno at the edge and in Node in a Netlify Function.

   A session is a signed statement of who you are, which door you came
   in by, and when it stops being true. The role rides along, but it is
   not trusted: panel-data.js looks the user up and takes the role from
   the stored record on every request, so a login turned off or
   demoted at 9am stops working at once rather than when the cookie
   expires. The signature proves only WHICH record to go and read.
   ===================================================================== */

const enc = new TextEncoder();

/* Base64url, because a cookie value cannot carry + / or =. */
export function b64url(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64url(str) {
  const pad = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pad + '='.repeat((4 - pad.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/* ---------- the session cookie -------------------------------------- */

export async function signSession(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body));
  return body + '.' + b64url(sig);
}

export async function readSession(token, secret) {
  if (!token || token.indexOf('.') === -1) return null;
  const [body, sig] = token.split('.');
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(secret),
      unb64url(sig), enc.encode(body));
  } catch { return null; }
  if (!ok) return null;

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(unb64url(body))); }
  catch { return null; }

  /* An expired session is not a session. Checked here rather than left
     to the cookie's Max-Age, because a cookie's lifetime is a hint the
     client can ignore and this is not. */
  if (!payload || typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
  return payload;
}

/* ---------- the six-digit code --------------------------------------
   Six digits is a million possibilities, which a script exhausts in
   seconds given the chance. Two things stop that: the login function
   refuses to give it the chance (delay, then lockout), and the stored
   value is run through PBKDF2 so that a leaked blob cannot simply be
   read. The iteration count is what makes an offline sweep of a
   million candidates expensive rather than instant.
   -------------------------------------------------------------------- */

export const CODE_ITERATIONS = 210000;

export function newCode() {
  /* Rejection-free: take 32 random bits and reduce. The tiny modulo
     bias across a million buckets is irrelevant here, but drawing from
     crypto rather than Math.random is not. */
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1000000).padStart(6, '0');
}

export function newSalt() {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashCode(code, salt, iterations = CODE_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(code)),
    'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unb64url(salt), iterations, hash: 'SHA-256' }, key, 256);
  return b64url(bits);
}

export async function checkCode(code, salt, expected, iterations = CODE_ITERATIONS) {
  const got = await hashCode(code, salt, iterations);
  /* Constant time over equal-length base64url strings. */
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/* ---------- the read-only key ---------------------------------------
   For unattended jobs that cannot type a code: the morning accounts
   sync and the other scheduled tasks. A key is a long random secret
   handed over once, kept by the caller's secret store (never by the
   AI that uses it), and sent as   Authorization: Bearer <key>.

   It only ever belongs to a READER login, and panel-data.js checks
   that on every request — so a key can read the business and cannot
   change one byte of it. Revoking it, removing the login, or changing
   its role ends it on the next request.

   Shape:  fo_read.<user id>.<secret>
   The user id rides in the key so the server can go straight to one
   record instead of trying every user. The secret is 32 random bytes,
   so it is stored as a plain SHA-256: there is nothing to brute-force,
   unlike a six-digit code, and PBKDF2 would only slow every request. */

export const KEY_PREFIX = 'fo_read.';

export async function hashKey(secret) {
  const bits = await crypto.subtle.digest('SHA-256', enc.encode(String(secret)));
  return b64url(bits);
}

/* The parts of a key from an Authorization header, or null. Shape is
   checked strictly so nothing odd reaches the store lookup. */
export function parseReadKey(header) {
  const m = /^Bearer\s+(fo_read\.[A-Za-z0-9-]{1,40}\.[A-Za-z0-9_-]{40,60})\s*$/.exec(header || '');
  if (!m) return null;
  const [, uid, secret] = m[1].split('.');
  return { uid, secret };
}

export async function checkKey(secret, expected) {
  if (!expected) return false;
  const got = await hashKey(secret);
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/* ---------- lockout ---------------------------------------------------
   Delay first, then lock. The delay handles the person who fat-fingered
   their own code; the lock handles everything that is not a person.
   -------------------------------------------------------------------- */

export const MAX_ATTEMPTS = 5;

export function backoffMs(attempts) {
  if (attempts <= 1) return 0;
  return Math.min(8000, 1000 * Math.pow(2, attempts - 2));  // 1s, 2s, 4s, 8s
}

/* ---------- how long a session lasts --------------------------------
   Per role, and here rather than in the login function, so the half
   that ISSUES a session and the half that verifies it read the same
   number. Two copies of a duration drift, and the symptom is a cookie
   the browser still sends and the server no longer accepts, which
   looks like a bug in neither half.

   Twelve hours is a working day: sign in in the morning, sign in
   again tomorrow. That is right for a person and wrong for the
   accounts sync, which runs unattended at about 7:30am and would find
   yesterday's sign-in expired every single time.

   Thirty days for a reader is only safe BECAUSE a reader cannot
   write — panel-data.js refuses every POST from one. The long session
   and the read-only rule are one decision, and granting the first
   without the second would be handing out a month-long key to the
   books. So this maps the role to a duration and nothing else gets a
   long one by default: an unknown role falls to twelve hours. */
export const SESSION_HOURS = { partner: 12, staff: 12, reader: 24 * 30 };
export const DEFAULT_SESSION_HOURS = 12;

export function sessionHours(role) {
  const h = SESSION_HOURS[role];
  return typeof h === 'number' && h > 0 ? h : DEFAULT_SESSION_HOURS;
}

export const SESSION_COOKIE = 'flatout_panel';

/* ---------- which door you came in by -------------------------------
   Three kinds of session now exist, and they must never be mistaken
   for one another:

     panel       Dan, Rocky, staff, the read-only sync. The staff tool.
     pm          a named person at a property management agency.
     contractor  a cleaner or a mover, who has no password at all.

   The last two belong to OUTSIDERS. They sign in at their own address,
   carry their own cookie, and are refused by the panel outright — not
   narrowed, refused. The whole reason these surfaces are separate from
   the panel is that the panel's default is "sees everything", and no
   outsider should ever be one role-check away from that default.

   `aud` is checked, not assumed. A session minted before this existed
   carries no `aud` at all, and those were all panel sessions, so an
   absent one reads as 'panel' — see PANEL_AUD. */
export const AUD_PANEL = 'panel';
export const AUD_PM = 'pm';
export const AUD_CONTRACTOR = 'contractor';

export const OUTSIDE_COOKIE = 'flatout_outside';

/* A property manager signs in for a fortnight. Long enough that they
   are not entering a code every time an agency needs a job done,
   short enough that a laptop left at a desk stops being a key to the
   portfolio within two weeks. A contractor's link has no session at
   all — the link IS the credential — so it is not in here. */
export const OUTSIDE_HOURS = { [AUD_PM]: 24 * 14 };
export const DEFAULT_OUTSIDE_HOURS = 24 * 14;

export function outsideHours(aud) {
  const h = OUTSIDE_HOURS[aud];
  return typeof h === 'number' && h > 0 ? h : DEFAULT_OUTSIDE_HOURS;
}

/* The audience a session is good for. Absent means panel, because
   every session minted before `aud` existed was one. */
export const audOf = session => (session && session.aud) || AUD_PANEL;

export function cookieHeader(value, maxAgeSeconds, name) {
  const bits = [
    `${name || SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',                 // the page never needs to read it
    'Secure',
    'SameSite=Lax',             // survives a normal link into the panel
    `Max-Age=${maxAgeSeconds}`
  ];
  return bits.join('; ');
}

export function readCookie(header, name) {
  if (!header) return '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
