/* =====================================================================
   FlatOut Employees Panel — DATA ADAPTER (Phase 2, Netlify Blobs)
   =====================================================================
   The only file that holds data or changes it. The UI calls the
   functions on `Data` and never touches a record directly.

   HOW THIS WORKS
   On boot, Data.init() loads everything once from /panel/api/data into
   memory. Reads then stay synchronous, exactly as they were in Phase 1,
   so index.html did not have to change. Every write updates memory
   immediately (so the screen responds at once) and queues a save to the
   server.

   WHAT THAT MEANS IN PRACTICE
   - If Rocky changes something, you won't see it until you reload.
     At two people and a few jobs a week that is fine; if it starts
     biting, the fix is a periodic refetch.
   - A save can fail. When it does the UI says so and keeps retrying —
     see onSaveState below. A change that silently failed to save is the
     worst outcome, so it is made loud.
   ===================================================================== */

const Data = (() => {
  'use strict';

  const API = '/panel/api/data';

  /* A session lasts 12 hours, so it will expire on someone mid-job.
     When it does, every request comes back 401 and the panel would
     otherwise look like it had simply stopped saving — the worst
     possible failure, because the person keeps working and trusts it.
     Send them to the code screen instead, with the way back included.
     Guarded so a burst of failed requests cannot redirect twice. */
  let leaving = false;
  function signedOut(res) {
    if (!res || res.status !== 401) return false;
    if (!leaving) {
      leaving = true;
      location.href = '/staff/?next=' + encodeURIComponent(location.pathname + location.hash);
    }
    return true;
  }

  /* ---------- fixed vocabulary ------------------------------------- */
  const SERVICES = { cleaning: 'Cleaning', rubbish: 'Rubbish removal', moving: 'Moving', storage: 'Storage' };
  const SERVICE_KEYS = Object.keys(SERVICES);
  /* Where a standalone one-off lands — a line with no contractor behind
     it, so no job order goes out for it. Deliberately NOT in SERVICES:
     that would make it a fifth service you could tick on a job and that
     contractors could cover, which it is not. It only ever exists on a
     job because you put a one-off line in it. */
  const EXTRAS_KEY = 'extras';
  const sectionLabel = k => SERVICES[k] || (k === EXTRAS_KEY ? 'Additional items' : k);
  /* ---------- who can do what ------------------------------------------
     OWNERS stays the two partners, because it is what profit splits
     across and what a job's "owner" means. Staff are users, not owners:
     they run jobs but have no share and no claim on the money screens.

     The split is deliberately coarse. Fine-grained permissions sound
     better and end up either unmaintained or worked around — two roles
     that everyone understands beat twelve nobody sets correctly. */
  const OWNERS = ['Daniel Bell', 'Rocky Lin'];

  const ROLES = {
    partner: {
      label: 'Partner',
      note: 'Everything, including money and settings.',
      can: { money: true, settings: true, costs: true, commission: true,
             contractors: true, rates: true, remove: true, audit: true }
    },
    staff: {
      label: 'Staff',
      note: 'Runs jobs and walk-throughs. No money screens, no settings, and contractor rates stay hidden.',
      /* Costs are off as well as the Money tab. A staff member who can
         see what a contractor charges can work out the margin, and that
         is the number you least want discussed on a job site. They
         still see the customer's price, because they have to quote. */
      can: { money: false, settings: false, costs: false, commission: false,
             contractors: true, rates: false, remove: false, audit: false }
    },
    /* A sign-in that can read the whole business and change none of it.

       It exists for the morning accounts sync: a scheduled task reads
       the panel and updates the accounts workbook. That needs to see
       everything a partner sees — the Money page, costs, commission —
       and needs to write nothing at all. Giving it a partner sign-in
       meant a job order could go out, or a payment be recorded, from
       an unattended overnight task that nobody is watching.

       It also solves a smaller problem: a panel session lasts twelve
       hours, so a sign-in done at 9am has expired by the next 7:30am
       sync. A reader's session runs for thirty days, which is only
       safe BECAUSE it cannot write. The two facts belong together and
       neither should be granted without the other.

       `readOnly` is the flag the server reads. The buttons the panel
       hides are a courtesy; the refusal in panel-data.js is the
       protection. */
    reader: {
      label: 'Read-only (AI sync)',
      note: 'Sees everything, including money. Cannot change anything at all. Signs in for thirty days.',
      can: { money: true, settings: false, costs: true, commission: true,
             contractors: true, rates: true, remove: false, audit: true },
      readOnly: true
    }
  };

  /* Whether this role may write at all. Asked in one place so the
     panel and the server cannot disagree about it. */
  const isReadOnly = role => !!(ROLES[role] && ROLES[role].readOnly);

  let users = [
    { id: 'u-dan',   name: 'Daniel Bell', role: 'partner', active: true },
    { id: 'u-rocky', name: 'Rocky Lin',   role: 'partner', active: true }
  ];

  const findUser = name => users.find(u => u.name === name) || null;
  /* An unknown name is treated as a partner, so an older record whose
     owner is not in the list never silently loses access. */
  const roleOf = name => (findUser(name) || {}).role || 'partner';
  const can = (name, what) => !!ROLES[roleOf(name)].can[what];
  const TITLES = { 'Daniel Bell': 'Executive Officer' };
  const MARGIN = 0.15;
  const ACCESS_ITEMS = ['Off-street parking', 'Stairs to unit', 'Keys with tenant', 'Power on',
    'Water on', 'Pets on property', 'Narrow access', 'Lockbox on site'];
  /* Eight stages. "New" exists because a job is now entered from the
     quote request before anyone has been to the property, and "Paid" is
     its own stage rather than being skipped: payment and issuing the
     job orders are two separate things you do. */
  /* The estimate is optional — most customers go straight to a quote —
     so it no longer has a stage of its own; it is a document you can
     issue at any point. Invoicing does have a stage, because "have we
     billed them yet" is a question worth being able to answer at a
     glance. Paid, Job orders out and Done keep their numbers so older
     jobs still land in the right place. */
  const STAGES = ['New', 'Scoped', 'Quoted', 'Accepted', 'Invoiced',
    'Paid', 'Job orders out', 'Done'];
  const SCHEMA = 2;  // bump when the shape of a stored job changes
  /* Standby: the flat is doing it themselves but wants us on file in case
   they need a last-minute clean. No urgency, no pipeline, no deadline —
   it just sits there until their move-out date comes round, when the
   panel asks you to deal with it. Nothing expires on its own: there is
   no server ticking away, and a record quietly deleting itself is not
   something you could notice had gone wrong. */
  const JOB_STATUS = { active: 'Active', standby: 'On standby', lost: 'Lost', cancelled: 'Cancelled' };

  /* Why money went back. `reduces` says whether the supply itself got
     smaller — which changes what they owe and, if you are registered,
     your output GST — or whether you are just returning money that was
     never yours to begin with. `cancels` marks the ones that end the
     job outright when refunded in full. */
  const REFUND_REASONS = {
    cancelled_customer: {
      label: 'Customer cancelled', reduces: true, cancels: true,
      blurb: 'You cancelled the job, so we have refunded what you paid.'
    },
    cancelled_us: {
      label: "We couldn't do it", reduces: true, cancels: true,
      blurb: 'We were unable to carry out the job, so we have refunded you in full.'
    },
    part_not_done: {
      label: "Part of the job didn't happen", reduces: true, cancels: false,
      blurb: 'Part of the work was not carried out, so we have credited you for it.'
    },
    goodwill: {
      label: 'Goodwill after a complaint', reduces: true, cancels: false,
      blurb: 'We have credited part of the price following your feedback.'
    },
    overpaid: {
      label: 'They paid too much', reduces: false, cancels: false,
      blurb: 'You paid more than the amount invoiced, so we have returned the difference.'
    },
    duplicate: {
      label: 'Paid twice', reduces: false, cancels: false,
      blurb: 'We received your payment twice, so we have returned the duplicate.'
    }
  };

  /* Refunds are stored as negative payments, so they net correctly
     everywhere money is summed without anything else having to know
     they exist. These two pull them back apart where the distinction
     matters. */
  const refundedTotal = j => (j.payments || [])
    .reduce((t, p) => t + (Number(p.amount) < 0 ? -Number(p.amount) : 0), 0);

  /* The part of the refunds that shrank the job rather than returning
     an overpayment — what comes off what they owed, and off supplies
     for GST. */
  const jobCredits = j => (j.payments || [])
    .reduce((t, p) => t + (p.refund && p.reduces ? Math.abs(Number(p.amount) || 0) : 0), 0);

  /* Credits dated inside a period, for the GST position and the P&L.
     Dated by when the refund happened, because a credit note belongs
     to the period it is issued in, not the period of the original job. */
  function creditsIn(fromISO, toISO) {
    /* Cancelled jobs are left out. Their income is counted as what you
       actually kept, which already has the refund taken off — counting
       the credit again here would deduct the same money twice. */
    return jobs.reduce((t, j) => t + (j.status === 'cancelled' ? 0 : (j.payments || [])
      .reduce((s, p) => s + (p.refund && p.reduces && p.on >= fromISO && p.on <= toISO
        ? Math.abs(Number(p.amount) || 0) : 0), 0)), 0);
  }

  /* ---------- expense categories ------------------------------------
     Everything FlatOut spends that is not a contractor. Without these
     the panel's "you kept" is just revenue minus contractor cost, which
     overstates what you made by every dollar you actually spend.

     `rate` is how much of the business portion IRD lets you deduct —
     1 for almost everything, 0.5 for entertainment. `share` is the
     default business-use fraction, which you override per expense for
     anything part-personal. `gst` is whether the supplier normally
     charges GST you could claim back: an overseas subscription or a
     bank fee often does not.

     Treatments follow the notes already agreed with the accountant.
     They are defaults for data entry, not tax advice. */
  const EXPENSE_CATEGORIES = {
    advertising:  { label: 'Advertising and marketing', rate: 1, share: 1, gst: true },
    contractors:  { label: 'Contractor payments', rate: 1, share: 1, gst: true, auto: true,
                    note: 'Comes from job orders — not entered by hand' },
    insurance:    { label: 'Insurance', rate: 1, share: 1, gst: true },
    software:     { label: 'Software and subscriptions', rate: 1, share: 1, gst: false,
                    note: 'Many are billed overseas with no NZ GST — check the invoice' },
    web:          { label: 'Domain, hosting and email', rate: 1, share: 1, gst: false },
    printing:     { label: 'Printing and stationery', rate: 1, share: 1, gst: true },
    workwear:     { label: 'Branded workwear', rate: 1, share: 1, gst: true,
                    note: 'Branded only. Ordinary clothes are not deductible' },
    professional: { label: 'Accountant and legal', rate: 1, share: 1, gst: true },
    subs:         { label: 'Professional subscriptions', rate: 1, share: 1, gst: true },
    training:     { label: 'Training', rate: 1, share: 1, gst: true },
    repairs:      { label: 'Repairs and maintenance', rate: 1, share: 1, gst: true },
    equipment:    { label: 'Equipment under $1,000', rate: 1, share: 1, gst: true,
                    note: 'Written off this year. Over $1,000 is depreciated instead' },
    bank:         { label: 'Bank and card fees', rate: 1, share: 1, gst: false,
                    note: 'Bank fees are GST-exempt' },
    interest:     { label: 'Interest', rate: 1, share: 1, gst: false },
    phone:        { label: 'Phone and internet', rate: 1, share: 0.7, gst: true,
                    note: 'Business share only — set what is honest and keep a basis for it' },
    home:         { label: 'Use of home as office', rate: 1, share: 1, gst: false,
                    note: 'Square-metre rate, or apportion by time and space' },
    vehicle:      { label: 'Vehicle running costs', rate: 1, share: 0.3, gst: true,
                    note: 'Actual costs × business share. Use the vehicle log for km instead' },
    travel:       { label: 'Travel and accommodation', rate: 1, share: 1, gst: true },
    entertainment:{ label: 'Entertainment and client meals', rate: 0.5, share: 1, gst: true,
                    note: 'Only 50% is deductible' },
    other:        { label: 'Other', rate: 1, share: 1, gst: true }
  };
  /* Entered by hand — contractor spend is derived from jobs. */
  const EXPENSE_KEYS = Object.keys(EXPENSE_CATEGORIES).filter(k => !EXPENSE_CATEGORIES[k].auto);

  /* How a site visit actually went, as opposed to cust.visit, which is
     only when it was booked for. A visit that did not go to plan is the
     commonest way a job stalls: you drive out, you cannot get in, and
     there is nowhere to put that, so the job sits at New looking like
     nobody has been. These three outcomes give it somewhere to go, and
     the two unhappy ones raise it on the Home screen. */
  const VISIT_OUTCOMES = {
    done: 'Visit done',
    noaccess: "Couldn't get in",
    revisit: 'Needs another visit'
  };
  const KEY_HOLDERS = ['Tenant', 'Property manager', 'Landlord', 'Lockbox on site',
    'Neighbour', 'With us', 'Not sorted yet'];

  function newVisit() {
    return { arrivedAt: null, present: '', requesterOnSite: false,
      authoriser: { name: '', role: '', phone: '' },
      keys: { holder: '', code: '', notes: '' },
      outcome: '', reason: '', outstanding: [] };
  }
  /* Older jobs have no visit at all, and a half-written one can come
     back from storage, so everything that reads it goes through here. */
  function jobVisit(j) {
    const v = (j && j.visit) || {};
    return { arrivedAt: v.arrivedAt || null,
      present: v.present || '',
      requesterOnSite: !!v.requesterOnSite,
      authoriser: Object.assign({ name: '', role: '', phone: '' }, v.authoriser || {}),
      keys: Object.assign({ holder: '', code: '', notes: '' }, v.keys || {}),
      outcome: VISIT_OUTCOMES[v.outcome] ? v.outcome : '',
      reason: v.reason || '',
      outstanding: Array.isArray(v.outstanding) ? v.outstanding : [] };
  }

  /* Who was there and who is authorising, with the "it was the person
     who asked for the job" shortcut already worked out. Everything that
     displays these goes through here, so nothing downstream has to know
     whether the names were typed or came off the customer record.

     Reading live from the record rather than copying the name in means
     a manager who changes their number stays correct on visits already
     recorded — they are the same person either way. */
  function visitPeople(j) {
    const v = jobVisit(j);
    if (!v.requesterOnSite) return { present: v.present, authoriser: v.authoriser, from: null };
    const c = j && j.custId ? getCustomer(j.custId) : null;
    const name = (c && c.name) || (j && j.cust && j.cust.name) || '';
    const phone = (c && c.phone) || (j && j.cust && j.cust.phone) || '';
    return {
      present: name,
      /* A role typed during this visit wins; otherwise whatever the
         record already knows them as. */
      authoriser: { name, phone, role: v.authoriser.role || (c && c.role) || '' },
      from: c || null
    };
  }
  const SIGNOFF_CHECKS = ['Contractor photos reviewed', 'Customer confirmed they are happy',
    'No damage or issues reported', 'Keys and access returned'];
  const PAYMENT_TERMS = ['14 days', '1 month', 'On completion (on site)'];
  const ALERT_TYPES = {
    accept: 'Customer accepts an estimate',
    pay: 'Customer pays or puts the deposit in',
    decline: 'Contractor declines a job order',
    silent: 'Contractor misses the 2-day reply window',
    done: 'Contractor marks a job done',
    caccept: 'Contractor accepts a job order'
  };

  /* ---------- dates ------------------------------------------------ */
  const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  /* NZ public holidays plus Canterbury Anniversary Day. Used by the
     2-business-day contractor reply window and the 3-business-day
     deposit, so nobody collects a strike over a long weekend.
     Add future years here as they are gazetted. */
  const HOLIDAYS = new Set([
    '2026-01-01', '2026-01-02', '2026-02-06', '2026-04-03', '2026-04-06',
    '2026-04-27', '2026-06-01', '2026-07-10', '2026-10-26', '2026-11-13',
    '2026-12-25', '2026-12-28',
    '2027-01-01', '2027-01-04', '2027-02-08', '2027-04-16', '2027-04-19',
    '2027-04-26', '2027-06-07', '2027-06-25', '2027-10-25', '2027-11-12',
    '2027-12-27', '2027-12-28'
  ]);
  const isBusinessDay = d => {
    const w = d.getDay();
    return w !== 0 && w !== 6 && !HOLIDAYS.has(isoDate(d));
  };
  function addBusinessDays(date, n) {
    const x = new Date(date), step = Math.sign(n);
    let left = Math.abs(n);
    while (left > 0) { x.setDate(x.getDate() + step); if (isBusinessDay(x)) left--; }
    return x;
  }
  function addDays(date, n) { const x = new Date(date); x.setDate(x.getDate() + n); return x; }

  /* Jobs saved before the stage list changed used seven stages with no
     "New": old 0 was the walk-through, and "Paid" was never reachable.
     Shifting every old stage up by one lands each job in the right
     place on the new list. Marked with a schema number so it only
     happens once. */
  function migrateJob(j) {
    if (!j) return j;
    if ((j.schema || 1) < 2) {
      j.stage = Math.min(STAGES.length - 1, (j.stage ?? 0) + 1);
      j.schema = 2;
    }
    if (!j.status) j.status = 'active';
    if (!Array.isArray(j.notes)) j.notes = [];
    if (!Array.isArray(j.log)) j.log = [];
    if (!Array.isArray(j.pos)) j.pos = [];
    if (!j.sections) j.sections = {};
    return j;
  }

  /* ---------- in-memory model, filled by init() -------------------- */
  let contractors = [], jobs = [], templates = [], alerts = [], customers = [], documents = [];
  let expenses = [], trips = [], assets = [], hoursLog = [], movements = [];
  let acceptances = [], portalGates = [];
  /* Agencies and the properties they manage.

     A job has always carried an address as a string, which is fine for
     a student who moves out once. It falls apart for a property
     manager, because the same flat comes back every twelve months and
     everything worth knowing about it — the standing scope, where the
     key safe is, what the bond did last time — belongs to the ADDRESS,
     not to any one tenancy.

     So an address becomes a record. That is what makes the second job
     at a property cheaper to run than the first, which is the actual
     margin in agency work. */
  let agencies = [], properties = [];
  /* The named people at those agencies, who sign in to see their own
     portfolio. Kept as their own kind rather than as panel users: an
     outsider must never appear in the list where Dan reasons about who
     can see the money. */
  let clients = [];
  let alertSettings = {};
  let ready = false;

  /* Everything that appears on a customer document and is not part of
     a particular job. Stored with the settings blob so the two owners
     share one set. GST is off until the partnership registers — it has
     to be a switch rather than a rewrite, because crossing the $60k
     threshold happens mid-season and not on a quiet afternoon. */
  const BUSINESS_DEFAULTS = {
    name: 'FlatOut NZ',
    entity: 'A partnership',
    nzbn: '9429053975751',
    place: 'Christchurch, New Zealand',
    phone: '027 408 6895',
    web: 'flatoutnz.co.nz',
    logo: '/images/logo-icon.png',
    signature: '',
    termsVersion: '1.0',
    quoteValidDays: 14,
    bank: { accountName: '', accountNumber: '', bank: '' },
    gstRegistered: false,
    gstNumber: '',
    gstRate: 0.15,
    /* The decision that costs money if it is made by accident.

       true  — the prices on the rate cards already include GST. Ticking
               "registered" changes nothing the customer sees and hands
               3/23 of every job to Inland Revenue out of what you keep.
       false — the rate cards are GST-exclusive, and 15% is added on top.
               The customer pays more; you keep what you kept before.

       Defaults to true because that is what unregistered prices are:
       a single all-in figure with no tax component. Registering without
       deciding this is the quiet 13% pay cut. */
    pricesIncludeGst: true,
    gstRegisteredFrom: '',
    gstFilingBasis: '2-monthly',
    /* The business's bank accounts, when there is more than one. Empty
       means one account and the single bank figure below. The first
       one is where customers pay in and contractors are paid from. */
    accounts: [],
    accountBalances: {}
  };
  /* The set FlatOut opened in December 2026. Offered as the starting
     list; names can be changed in Settings later. */
  const DEFAULT_ACCOUNTS = [
    { id: 'main', name: 'Main' }, { id: 'customer', name: 'Customer money' },
    { id: 'gst', name: 'GST' }, { id: 'tax', name: 'Tax' }, { id: 'savings', name: 'Savings' }];
  let business = Object.assign({}, BUSINESS_DEFAULTS);
  /* Quote-form submissions posted in by the form's Apps Script. */
  let enquiries = [];

  /* GST from a date, not from a day someone remembers. The tick in
     Settings says "we are registered"; "Registered from" says when
     that starts. Until that date arrives nothing changes: documents
     keep saying no GST is charged. From it, every new document adds
     GST without anyone touching Settings on New Year's Day.

     `business.gstRegistered` stays the stored tick. Everything that
     prices or prints asks gstOnNow(); the Settings form shows the tick
     (gstTicked) so saving it never writes the date's answer back over
     what was chosen. Jobs already quoted keep their locked prices. */
  const todayNZ = () => new Intl.DateTimeFormat('en-CA',
    { timeZone: 'Pacific/Auckland' }).format(new Date());
  const gstOnNow = () => !!business.gstRegistered &&
    (!business.gstRegisteredFrom || todayNZ() >= business.gstRegisteredFrom);
  const effectiveBusiness = () => Object.assign(JSON.parse(JSON.stringify(business)),
    { gstRegistered: gstOnNow(), gstTicked: !!business.gstRegistered });

  const getContractor = id => contractors.find(c => c.id === id) || null;
  const getCustomer = id => customers.find(c => c.id === id) || null;
  const contractorsCovering = key => contractors.filter(c => c.services.includes(key));
  const getRateItem = (cid, iid) => getContractor(cid)?.items.find(i => i.id === iid) || null;

  /* ---------- our own labour, billed through a contractor -------------
     When the partners do a moving job themselves they are booked in as
     a contractor called US, so the whole payment landed in the panel as
     a contractor cost. Only part of it is: the van hire, the insurance
     and the mileage are real money leaving the business, but the hourly
     rates and the call-out are the partners being paid for their own
     time. Treating that as a cost understated the profit the two of
     them actually share, and the tax each of them has to set aside.

     A contractor carries `isUs`, and on such a contractor every rate
     item carries a category. Anything not marked as labour is a cost,
     which is the safe default: a new item wrongly treated as profit
     would overstate what the partnership earned. */
  const ITEM_CATS = { labour: 'Our labour', pass: 'Pass-through' };
  const isUsContractor = cid => !!(getContractor(cid) || {}).isUs;
  const itemCat = i => (i && i.cat === 'labour') ? 'labour' : 'pass';

  /* Whether a FROZEN line was our own labour. The question is answered
     off the line as it was locked, never off the rate card as it
     stands now — the whole point of the price lock is that a job
     already quoted does not move when a rate card is edited, and that
     has to cover the labour split too, or last quarter's profit
     changes the day someone retypes an hourly rate. */
  const frozenIsLabour = f => !!(f && f.us && f.cat === 'labour');
  const getJob = id => jobs.find(j => j.id === id) || null;
  const getTemplate = id => templates.find(t => t.id === id) || null;
  const livePos = job => job.pos.filter(p => p.status !== 'replaced');
  const findPo = (job, no) => job.pos.find(p => p.no === no) || null;

  /* ids. Jobs and POs are numbered from what already exists rather than
     from a stored counter, so two people creating records at once can't
     both be handed the same number by a stale counter. Items and new
     contractors get random ids, which can't collide at all. */
  const rid = () => Math.random().toString(36).slice(2, 10);
  /* Job numbers, like document numbers, must never come round again.
     Taking the highest id in use meant a deleted job's number was
     handed to the next new job — and a job's documents, portal link
     and acceptances are all filed under its id, so the new customer's
     page came up carrying the deleted customer's invoices, receipts
     and credit notes. It happened on a real job: ZZ Test opened
     showing twelve documents belonging to somebody else.

     Deleting the documents with the job would be the other fix, and
     it is the wrong one: what was sent to a customer is a record you
     keep. So the counter only ever goes up, the orphans stay where
     they are, and nothing reaches them again. */
  function nextJobId() {
    const seen = jobs.reduce((m, j) => Math.max(m, Number(String(j.id).replace(/\D/g, '')) || 0), 1000);
    /* Documents outlive their job, so the highest number they mention
       counts too — that is what a deleted job leaves behind. */
    const inDocs = documents.reduce((m, d) =>
      Math.max(m, Number(String(d.jobId || '').replace(/\D/g, '')) || 0), 0);
    business.jobNo = business.jobNo || {};
    const next = Math.max(seen, inDocs, Number(business.jobNo.J) || 0) + 1;
    business.jobNo.J = next;
    saveBusiness();
    return 'J-' + next;
  }
  function nextPoNo() {
    const max = jobs.flatMap(j => j.pos).reduce((m, p) => Math.max(m, Number(String(p.no).replace(/\D/g, '')) || 0), 0);
    return 'PO-' + String(max + 1).padStart(4, '0');
  }
  function slug(name) {
    let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'contractor';
    let id = base, n = 2;
    while (getContractor(id)) id = `${base}-${n++}`;
    return id;
  }

  /* ---------- saving ----------------------------------------------- */
  /* Saves are queued per record and retried. The UI is told about the
     state so an unsaved change is visible rather than silent. */
  const pending = new Map();      // key -> {kind, id, value}
  let saving = false, failures = 0, saveListener = null;

  function reportSave() {
    if (!saveListener) return;
    saveListener(pending.size === 0 && !saving ? 'saved' : failures ? 'failing' : 'saving');
  }

  function queueSave(kind, id, value) {
    pending.set(`${kind}/${id || ''}`, { kind, id, value });
    reportSave();
    flush();
  }

  let flushTimer = null;
  function flush() {
    if (saving || !pending.size) return;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(runFlush, failures ? Math.min(30000, 1000 * 2 ** failures) : 150);
  }

  async function runFlush() {
    if (saving || !pending.size) return;
    saving = true;
    reportSave();
    /* Everything waiting goes in one request. One action in the panel
       touches several records — the job, a document, an acceptance —
       and sending them one at a time meant one round trip each, which
       is what made a single step take seconds. */
    const batch = [...pending.entries()].slice(0, 50);
    const items = batch.map(([, it]) => ({ kind: it.kind, id: it.id, value: it.value }));
    try {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(items.length === 1
          ? { action: 'put', ...items[0] }
          : { action: 'putMany', items })
      });
      if (signedOut(res)) return;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      if (body.error) throw new Error(body.error);
      /* Only clear what was actually sent. Anything queued while the
         request was in flight stays, and the next flush picks it up. */
      for (const [key, it] of batch) {
        if (pending.get(key) === it) pending.delete(key);
      }
      failures = 0;
    } catch (err) {
      failures++;
      console.error('Save failed, will retry:', err);
    } finally {
      saving = false;
      reportSave();
      if (pending.size) flush();
    }
  }

  const saveJobRecord = j => queueSave('job', j.id, j);
  const saveContractor = c => queueSave('contractor', c.id, c);
  const saveSettings = () => queueSave('settings', '', alertSettings);
  const saveBusiness = () => queueSave('business', '', business);
  const saveDocument = d => queueSave('document', d.id, d);
  const saveAcceptance = a => queueSave('acceptance', a.jobId, a);

  /* Acceptance is kept in its own record rather than on the job. The
     customer's page writes it without a password, and the panel holds
     jobs in memory and saves them whole — so a field on the job could
     be wiped by the next save from here. Keeping it apart means
     neither side can clobber the other. */
  const getAcceptance = jobId => acceptances.find(a => a.jobId === jobId) || null;
  const portalGate = jobId => portalGates.find(g => g.jobId === jobId)
    || { jobId, tries: 0, openedAt: null };

  async function removeRecord(kind, id) {
    try {
      await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'del', kind, id })
      });
    } catch (err) { console.error('Delete failed:', err); }
  }

  /* ---------- alerts ----------------------------------------------- */
  let alertListener = null;
  function raiseAlert(job, type, text) {
    const to = OWNERS.filter(o => alertSettings[o]?.types[type] && (!alertSettings[o].mineOnly || job.owner === o));
    if (!to.length) return;
    const a = { id: String(Date.now()) + '-' + rid(), type, jobId: job.id, text,
      at: new Date().toLocaleString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }),
      to, readBy: [] };
    alerts.unshift(a);
    queueSave('alert', a.id, a);
    if (alertListener) alertListener(a);
  }

  /* ---------- money ------------------------------------------------
     A job is priced off the contractor's rate card, and rate cards
     change. Once an estimate has gone to a customer those numbers have
     to stop moving: putting GECS's hourly rate up must not quietly
     rewrite what a job you finished in March says it cost, or what a
     customer was quoted and has already paid.

     So sending the estimate takes a copy of every rate the job uses,
     and from then on the job is priced from its own copy. Jobs that
     have not been quoted yet still follow the live rate card, which is
     what you want while you are still pricing. */
  function lineItem(section, iid) {
    return (section.frozen && section.frozen[iid]) || getRateItem(section.contractorId, iid);
  }
  /* A one-off line is not on anyone's rate card — it carries its own
     name, unit and price, written straight into the section's frozen
     map. lineItem then finds it by the normal frozen path, so costing,
     the documents and the price lock all work with no special cases.

     `oneoff: true` is what marks it, and it is the whole reason the
     re-freeze below has to be careful: rebuilding `frozen` from the
     rate card would wipe every one-off on the job, because there is
     nothing on a rate card to rebuild them from. */
  const isOneOff = i => !!(i && i.oneoff);
  const oneOffLines = s => Object.keys(s.lines || {})
    .filter(iid => isOneOff(s.frozen && s.frozen[iid]));

  /* A one-off can carry its own commission rate, set per line when you
     add it, independent of the job's rate.

       comm absent or null → the price you typed is what they pay.
       comm a number       → the price you typed is the COST, and that
                             rate goes on top, exactly like a rate-card
                             line but at this line's own percentage.

     Absent is the default because that is what a one-off usually is: a
     skip hire or a locksmith you are passing straight through. The rate
     is frozen onto the line when it is created, so changing the job's
     commission later never moves it. */
  const oneOffComm = i => {
    const r = i && i.comm;
    return (typeof r === 'number' && isFinite(r) && r >= 0 && r <= 1) ? r : null;
  };
  const isFixedLine = i => isOneOff(i) && oneOffComm(i) === null;
  /* Every one-off on the job, split by whether it carries a rate. */
  function oneOffTotals(job) {
    let fixed = 0, markedCost = 0, markedPrice = 0;
    if (!job || !job.sections) return { fixed, markedCost, markedPrice };
    Object.values(job.sections).forEach(s => {
      oneOffLines(s).forEach(iid => {
        const i = s.frozen[iid], cost = s.lines[iid] * i.rate, c = oneOffComm(i);
        if (c === null) fixed += cost;
        else { markedCost += cost; markedPrice += Math.round(cost * (1 + c)); }
      });
    });
    return { fixed, markedCost, markedPrice };
  }

  /* One place that decides what a valid one-off is, so a draft in the
     walk-through and a line added to a live job refuse the same bad
     input in the same words. */
  function validateOneOff({ name, amount, qty, unit, sectionKey, comm } = {}) {
    const label = String(name || '').trim();
    if (!label) return { error: 'Give the one-off a name — it goes on the customer’s quote.' };
    if (label.length > 80) return { error: 'That name is too long for a quote line. Keep it under 80 characters.' };

    const price = Number(amount);
    if (!isFinite(price) || price <= 0) return { error: 'Enter a price above $0.' };
    if (price > 100000) return { error: 'That price looks wrong. Enter it in dollars, not cents.' };

    const n = qty === undefined || qty === '' || qty === null ? 1 : Number(qty);
    if (!isFinite(n) || n <= 0 || n !== Math.round(n) || n > 999) {
      return { error: 'Quantity has to be a whole number between 1 and 999.' };
    }

    /* Empty, null or undefined all mean "no commission on this line",
       which is the default. Anything else has to be a real rate. */
    let rate = null;
    if (comm !== undefined && comm !== null && String(comm).trim() !== '') {
      rate = Number(comm);
      if (!isFinite(rate) || rate < 0 || rate > 1) {
        return { error: 'Pick a commission for this line, or leave it on no commission.' };
      }
    }

    return { label, price, n, comm: rate,
      unit: String(unit || '').trim().slice(0, 24) || 'each',
      key: sectionKey && SERVICE_KEYS.indexOf(sectionKey) !== -1 ? sectionKey : EXTRAS_KEY };
  }

  /* Copy the rates this section currently uses onto the section itself.
     `only` fills gaps without touching rates already frozen, which is
     what happens when an item is added to a job that is already out.

     One-off lines are carried over either way. They are not a cached
     copy of a live rate, so there is no newer version of them to pick
     up, and dropping them would silently delete a line the customer
     has already been quoted for. */
  function freezeSection(s, onlyGaps) {
    const frozen = onlyGaps ? Object.assign({}, s.frozen) : {};
    if (!onlyGaps) {
      oneOffLines(s).forEach(iid => { frozen[iid] = s.frozen[iid]; });
    }
    Object.keys(s.lines).forEach(iid => {
      if (frozen[iid] && (onlyGaps || isOneOff(frozen[iid]))) return;
      const i = getRateItem(s.contractorId, iid);
      /* `us` and `cat` are locked with the rate, so what counts as our
         own labour on this job is settled now and cannot be changed
         later by editing the rate card. */
      /* The customer-facing wording and the attendance flag freeze with
         the rate for the same reason the rate does: a document that
         went out describing a bedroom clean one way must not start
         describing it another way because the rate card was reworded
         afterwards. */
      if (i) frozen[iid] = { id: i.id, name: i.name, unit: i.unit, type: i.type, rate: i.rate,
        section: i.section, us: isUsContractor(s.contractorId), cat: itemCat(i),
        ...(i.desc ? { desc: i.desc } : {}),
        ...(i.shown ? { shown: i.shown } : {}),
        ...(i.attendance ? { attendance: true } : {}) };
    });
    s.frozen = frozen;
  }
  function freezeJob(j, onlyGaps) {
    Object.values(j.sections).forEach(s => freezeSection(s, onlyGaps));
    if (!onlyGaps) j.pricedAt = isoDate(new Date());
  }

  function sectionCost(section) {
    return Object.entries(section.lines).reduce((t, [iid, q]) => {
      const i = lineItem(section, iid);
      return t + (i ? q * i.rate : 0);
    }, 0);
  }
  function jobCost(job) {
    return Object.values(job.sections).reduce((t, s) => t + sectionCost(s), 0);
  }

  /* How a section's cost splits between our own labour and real
     outgoings. Only the lines frozen as ours count, so an unlocked job
     reads off the live rate card and a locked one reads off what was
     locked — the same rule the price itself follows. */
  function sectionSplit(section) {
    let labour = 0, pass = 0;
    Object.entries(section.lines).forEach(([iid, q]) => {
      const f = section.frozen && section.frozen[iid];
      const i = f || getRateItem(section.contractorId, iid);
      if (!i) return;
      const amount = q * i.rate;
      const ours = f
        ? frozenIsLabour(f)
        : (isUsContractor(section.contractorId) && itemCat(i) === 'labour');
      if (ours) labour += amount; else pass += amount;
    });
    return { labour, pass };
  }

  /* The same for a whole job. `labour` is the partners' own time and
     belongs in profit; `pass` is money that actually leaves. */
  function jobSplit(job) {
    return Object.values(job.sections).reduce((t, s) => {
      const d = sectionSplit(s);
      return { labour: t.labour + d.labour, pass: t.pass + d.pass };
    }, { labour: 0, pass: 0 });
  }
  /* Commission is per job, not global. Student flats take the standard
     rate; some jobs are referrals at nothing, and a landlord or a
     retirement village is a different conversation. A job that has
     never been set keeps the standard rate, so every job that already
     exists prices exactly as it did before.

     It is frozen with the rates: once the quote is out, changing the
     commission must not quietly rewrite a number the customer has
     already been given. Re-pricing is the way to move it. */
  const COMMISSION_CHOICES = [0, 0.05, 0.10, 0.15, 0.20, 0.25, 0.30];
  function jobCommission(job) {
    const r = job && job.commission;
    return (typeof r === 'number' && isFinite(r) && r >= 0 && r <= 1) ? r : MARGIN;
  }

  /* What the no-commission one-offs add up to: the lines where the
     figure you typed is the figure they pay. */
  const jobFixedTotal = job => oneOffTotals(job).fixed;

  /* `cost` is the job's whole cost, one-off lines included, which is
     what jobCost returns. Three buckets come out of it:

       - fixed one-offs      pass through untouched
       - one-offs with a rate get their own rate
       - everything else      gets the job's rate

     Taking the full cost rather than the commissionable part keeps
     every existing caller correct without having to know that one-offs
     exist at all. */
  const customerPrice = (cost, job) => {
    /* A staff session is sent its jobs with every rate blanked, so
       there is nothing here to work a price out from. The server sends
       the figure instead, already worked out, and this is where it
       gets used. A partner's jobs never carry it, so the ordinary path
       is untouched — and a genuinely unpriced job still reads zero. */
    if (job && job.pricedTotal != null && !cost) return job.pricedTotal;
    const { fixed, markedCost, markedPrice } = oneOffTotals(job);
    /* Guard against a caller passing something other than jobCost: the
       base can never go negative. */
    const base = Math.max(0, cost - fixed - markedCost);
    const net = Math.round(base * (1 + jobCommission(job))) + fixed + markedPrice;
    /* Everything downstream — the documents, the payment schedule, the
       Money screen — treats this as the figure the customer actually
       pays. So GST is added here, once, and nothing else has to know
       about it. On GST-inclusive prices the figure is already gross and
       is returned untouched. */
    return gstOnNow() && !business.pricesIncludeGst
      ? Math.round(net * (1 + business.gstRate))
      : net;
  };

  /* The GST sitting inside a gross figure: 3/23 at 15%. Returns 0 when
     you are not registered, so callers need no special case.

     Deliberately not rounded. The documents show this to the cent, and
     a period total that rounds every job first drifts away from the
     sum of the invoices — which is the one number a return must match.
     Formatting rounds at the point of display instead. */
  const gstWithin = gross => gstOnNow()
    ? gross - (gross / (1 + business.gstRate)) : 0;
  const exGst = gross => gross - gstWithin(gross);

  /* Contractor cost in a period that carries reclaimable GST — only the
     sections run by contractors who are themselves registered. Declared
     here because both the GST position and the P&L need it. */
  function claimableCostIn(fromISO, toISO) {
    return jobs.filter(j => j.status === 'active'
        && j.cust.moveDate >= fromISO && j.cust.moveDate <= toISO)
      .reduce((t, j) => t + Object.values(j.sections).reduce((s, sec) => {
        const c = sec.contractorId ? getContractor(sec.contractorId) : null;
        /* Only the pass-through part of our own section can carry an
           input credit. There is no GST to claim on paying yourself
           for your own hours — nobody invoiced you for them. */
        return s + (c && c.gstRegistered ? sectionSplit(sec).pass : 0);
      }, 0), 0);
  }

  function paymentTerms(job) {
    const total = customerPrice(jobCost(job), job);

    /* A job can be priced before it has a date. The shape stays the
       same so nothing downstream has to special-case it; the dates are
       simply null, and whatever displays them says so. */
    if (!job.cust.moveDate) {
      if (total <= 500) {
        return { kind: 'Full payment', amount: total, due: null,
          note: 'Paid in full 2 days before the job' };
      }
      const half = Math.round(total / 2);
      return { kind: '50% deposit', amount: half, due: null, balance: total - half,
        balanceDue: null,
        note: '50% deposit 3 business days before the job, balance 14 days after the deposit' };
    }

    const move = parseDate(job.cust.moveDate);
    if (total <= 500) {
      return { kind: 'Full payment', amount: total, due: addDays(move, -2),
        note: 'Paid in full 2 days before the job' };
    }
    const depositDue = addBusinessDays(move, -3);
    const half = Math.round(total / 2);
    return { kind: '50% deposit', amount: half, due: depositDue, balance: total - half,
      balanceDue: addDays(depositDue, 14),
      note: '50% deposit 3 business days before the job, balance 14 days after the deposit' };
  }

  /* ---------- scorecard -------------------------------------------- */
  function getScorecard(cid) {
    const c = getContractor(cid);
    if (!c) return { sent: 0, rate: null, rating: ['p-grey', 'No orders yet'], acc: 0, dec: 0, sil: 0, hrs: 0, strikes: 0 };
    const pos = jobs.flatMap(j => j.pos).filter(p => p.contractorId === cid && p.status !== 'awaiting');
    const acc = c.hist.acc + pos.filter(p => p.status === 'accepted' || p.status === 'done').length;
    const dec = c.hist.dec + pos.filter(p => p.status === 'declined' || (p.status === 'replaced' && p.reason)).length;
    const sil = c.hist.sil + pos.filter(p => p.status === 'silent' || (p.status === 'replaced' && p.wasSilent)).length;
    const sent = acc + dec + sil;
    const rate = sent ? acc / sent : null;
    const rating = !sent ? ['p-grey', 'No orders yet']
      : (c.strikes >= 2 || rate < 0.6) ? ['p-bad', 'At risk']
      : (c.strikes || rate < 0.85) ? ['p-warn', 'Watch']
      : ['p-ok', 'Reliable'];
    return { sent, acc, dec, sil, rate, hrs: c.hist.hrs, strikes: c.strikes, rating };
  }

  /* ---------- customers --------------------------------------------
     A customer is their own record, and a job points at one. That is
     what makes changing a phone number change it everywhere rather
     than only on the job you happened to be looking at.

     Matching is on phone and email only — never the address. Students
     move house every year, and two flatmates share one address while
     being two different customers. Names are far too weak to match on:
     there is more than one Sarah Wilson in Ilam. */

  /* The last 8 digits, so 021 123 4567, +64 21 123 4567 and
     0064211234567 are recognised as the same number. */
  function phoneKey(v) {
    const d = String(v || '').replace(/\D/g, '');
    return d.length >= 8 ? d.slice(-8) : '';
  }
  function emailKey(v) {
    const e = String(v || '').trim().toLowerCase();
    return /\S+@\S+/.test(e) ? e : '';
  }
  /* The quote form has a single "best contact" answer, so whichever
     field it landed in, work out which is which by looking at it. */
  function pickEmail(...vals) { return vals.map(emailKey).find(Boolean) || ''; }
  function pickPhone(...vals) {
    return vals.find(v => !emailKey(v) && String(v || '').replace(/\D/g, '').length >= 7) || '';
  }

  function findCustomerByContact(phone, email, exceptId) {
    const p = phoneKey(phone), e = emailKey(email);
    if (!p && !e) return null;
    return customers.find(c => c.id !== exceptId &&
      ((p && phoneKey(c.phone) === p) || (e && emailKey(c.email) === e))) || null;
  }

  function customerSlug(name) {
    const base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'customer';
    let id = base, n = 2;
    while (getCustomer(id)) id = `${base}-${n++}`;
    return id;
  }

  function newCustomerRecord(f) {
    return {
      id: customerSlug(f.name), name: String(f.name || '').trim(),
      phone: String(f.phone || '').trim(), email: String(f.email || '').trim(),
      contact: f.contact === 'Email' ? 'Email' : 'Text',
      notes: String(f.notes || '').trim(),
      /* What they are to the property — "Property manager", "Tenant",
         "Landlord". Kept on the person rather than the job, because a
         property manager is the same thing on every job they send you,
         and typing it out each time is the thing this spares you. */
      role: String(f.role || '').trim(),
      created: isoDate(new Date())
    };
  }
  const saveCustomer = c => queueSave('customer', c.id, c);

  /* ---------- agencies and properties -------------------------------
     A property is an address that outlives its tenants. An agency is
     who manages it, and the thing a login belongs to.

     Matching is on a normalised address, because "12 Clyde Rd" and
     "12 Clyde Road" typed four months apart are the same flat, and a
     property history that quietly splits in two is worse than no
     history at all. */
  const saveAgency = a => queueSave('agency', a.id, a);
  const saveClient = c => queueSave('client', c.id, c);
  const saveProperty = p => queueSave('property', p.id, p);
  const getAgency = id => agencies.find(a => a.id === id) || null;
  const getProperty = id => properties.find(p => p.id === id) || null;

  /* Street types people shorten. The list is deliberately short: a
     wrong merge is far worse than a missed one, so only the forms
     that are unambiguous in Christchurch are folded. */
  /* Money to the cent, in one place, because a figure rounded in two
     different ways is a figure that disagrees with itself. */
  const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

  const STREET_WORDS = {
    rd: 'road', st: 'street', ave: 'avenue', av: 'avenue', ln: 'lane',
    dr: 'drive', cres: 'crescent', pl: 'place', tce: 'terrace',
    terr: 'terrace', hwy: 'highway', pde: 'parade', blvd: 'boulevard',
    sq: 'square', cl: 'close', ct: 'court'
  };

  function addressKey(address) {
    const words = String(address || '')
      .toLowerCase()
      /* A unit or flat number is part of the address and must survive:
         3/12 Clyde Road is not 12 Clyde Road. Only punctuation that
         carries no meaning goes. */
      .replace(/[.,]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .map(w => STREET_WORDS[w.replace(/[^a-z]/g, '')] || w)
      /* Suburb and city are dropped from the key: the same flat is
         written "12 Clyde Rd" on one job and "12 Clyde Road, Ilam,
         Christchurch" on the next. The street line is what identifies
         it. */
      .filter(w => !['christchurch', 'nz', 'new', 'zealand'].includes(w));
    /* Cut at the suburb, which in practice is whatever follows the
       street type. Everything up to and including the street word is
       the identifying part. */
    const typeAt = words.findIndex(w => Object.values(STREET_WORDS).includes(w));
    const core = typeAt >= 0 ? words.slice(0, typeAt + 1) : words;
    return core.join(' ').replace(/[^a-z0-9/ ]/g, '').trim();
  }

  function findPropertyByAddress(address, exceptId) {
    const k = addressKey(address);
    if (!k) return null;
    return properties.find(p => p.id !== exceptId && addressKey(p.address) === k) || null;
  }

  function propertySlug(address) {
    const base = addressKey(address).replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'property';
    let id = base, n = 2;
    while (getProperty(id)) id = `${base}-${n++}`;
    return id;
  }

  function newPropertyRecord(f) {
    return {
      id: propertySlug(f.address),
      address: String(f.address || '').trim(),
      /* The suburb is kept for display even though it is not part of
         the key, because "12 Clyde Road" on its own is ambiguous to a
         person in a way it is not to the matcher. */
      suburb: String(f.suburb || '').trim(),
      agencyId: f.agencyId || null,
      /* What this flat always needs. Applied to a new job at this
         address so nobody has to remember the oven again. */
      standing: { sections: [], notes: '' },
      /* Where the key safe is, which gate, where to park. The
         institutional knowledge that currently lives in Dan's head and
         is rediscovered every tenancy. */
      access: '',
      notes: String(f.notes || '').trim(),
      created: isoDate(new Date())
    };
  }

  const propertyJobs = id => jobs.filter(j => j.propertyId === id);

  function agencySlug(name) {
    const base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'agency';
    let id = base, n = 2;
    while (getAgency(id)) id = `${base}-${n++}`;
    return id;
  }

  /* Point a job at a property, making the record if this address has
     not been seen before. Same shape as attachCustomer, and for the
     same reason: there is no such thing as a job without an address,
     so there is no reason for a job without a property. */
  /* One contractor's public liability cover, as of today. Returns null
     when it is current, and otherwise what is wrong with it in a shape
     the screen and the job order can both use. A certificate on file
     with no expiry date counts as missing: an undated certificate
     proves nothing about today. */
  function coverProblem(c) {
    if (!c) return null;
    /* One field, the same one the contractor screen edits and insPill
       reads. A second source of truth here would mean the pill and the
       warning could disagree. */
    const raw = c.insurance || '';
    if (!raw) return { id: c.id, name: c.name, state: 'none', expiry: '', days: null };
    const when = parseDate(raw);
    if (!when || isNaN(when)) {
      return { id: c.id, name: c.name, state: 'none', expiry: '', days: null };
    }
    /* Measured against the start of today, so a certificate expiring
       today is still current all day. */
    const days = Math.round((when - startOfDay(new Date())) / 864e5);
    if (days < 0) {
      return { id: c.id, name: c.name, state: 'expired', expiry: raw, days };
    }
    return null;
  }

  /* Where an acceptance came from, in words rather than a code. The
     three doors are the customer's own job page, the manager portal,
     and you taking it verbally. */
  const acceptHow = a => a && a.how === 'portal' ? 'in the manager portal'
    : a && a.how === 'online' ? 'on their job page'
    : a && a.how ? String(a.how) : 'online';

  function attachProperty(job, propertyId, byOwner) {
    let p = propertyId ? getProperty(propertyId) : null;
    if (!p) {
      p = findPropertyByAddress(job.cust.address);
      if (!p) {
        p = newPropertyRecord({ address: job.cust.address });
        properties.push(p);
        saveProperty(p);
        if (byOwner) job.log.push(`Property record created by ${byOwner}`);
      } else if (byOwner) {
        job.log.push(`Matched to ${p.address}, which you have worked at before`);
      }
    }
    job.propertyId = p.id;
    return p;
  }

  const customerJobs = id => jobs.filter(j => j.custId === id);

  /* The job keeps its own copy of the contact details so that search,
     export and every existing screen keep working untouched. The
     customer record is the source of truth: an edit there is written
     through to each of their jobs, and logged on each one. */
  function syncJobsToCustomer(c, byOwner) {
    const touched = [];
    customerJobs(c.id).forEach(j => {
      const before = `${j.cust.name}|${j.cust.phone}|${j.cust.email || ''}|${j.cust.contact}`;
      j.cust.name = c.name; j.cust.phone = c.phone;
      j.cust.email = c.email; j.cust.contact = c.contact;
      if (`${c.name}|${c.phone}|${c.email}|${c.contact}` !== before) {
        if (byOwner) j.log.push(`Customer details updated by ${byOwner}`);
        saveJobRecord(j);
        touched.push(j.id);
      }
    });
    return touched;
  }

  /* ---------- building customer records out of existing jobs -------
     Jobs saved before customers existed carry the details inline. This
     works out what the customer list would be, grouping on phone and
     email, and is shown for checking before anything is written. */
  function planCustomerMigration() {
    const groups = [];
    jobs.filter(j => !j.custId).forEach(j => {
      const phone = pickPhone(j.cust.phone, j.cust.email);
      const email = pickEmail(j.cust.email, j.cust.phone);
      const p = phoneKey(phone), e = emailKey(email);
      let g = groups.find(x => (p && x.phones.has(p)) || (e && x.emails.has(e)));
      if (!g) {
        g = { name: j.cust.name || 'Unnamed', phone, email,
          contact: j.cust.contact === 'Email' ? 'Email' : 'Text',
          phones: new Set(), emails: new Set(), jobs: [] };
        groups.push(g);
      }
      if (p) g.phones.add(p);
      if (e) g.emails.add(e);
      // Prefer the most recent job's spelling of the name and any
      // detail an earlier job was missing.
      if (!g.phone && phone) g.phone = phone;
      if (!g.email && email) g.email = email;
      g.jobs.push(j.id);
    });
    return groups.map(g => ({ name: g.name, phone: g.phone, email: g.email,
      contact: g.contact, jobs: g.jobs }));
  }

  /* Point a new job at a customer. If you picked an existing one, their
     record wins over what was typed, so one person cannot end up with
     two spellings of their own phone number. Otherwise a new record is
     made from the job's details — there is no such thing as a job
     without a customer. */
  function attachCustomer(job, custId, byOwner) {
    let c = custId ? getCustomer(custId) : null;
    if (!c) {
      const phone = pickPhone(job.cust.phone, job.cust.email);
      const email = pickEmail(job.cust.email, job.cust.phone);
      c = findCustomerByContact(phone, email);
      if (!c) {
        c = newCustomerRecord({ name: job.cust.name, phone, email, contact: job.cust.contact });
        customers.push(c);
        saveCustomer(c);
        job.log.push(`Customer record created by ${byOwner}`);
      } else {
        job.log.push(`Matched to existing customer ${c.name}`);
      }
    } else {
      job.log.push(`Added to ${c.name}'s existing customer record`);
    }
    job.custId = c.id;
    job.cust.name = c.name;
    job.cust.phone = c.phone;
    job.cust.email = c.email;
    job.cust.contact = c.contact;
    return c;
  }

  function runCustomerMigration(plan, byOwner) {
    let made = 0, linked = 0;
    plan.forEach(g => {
      const c = newCustomerRecord(g);
      customers.push(c);
      saveCustomer(c);
      made++;
      g.jobs.forEach(id => {
        const j = getJob(id);
        if (!j) return;
        j.custId = c.id;
        j.cust.email = c.email;
        j.cust.phone = c.phone;
        j.log.push(`Linked to customer record by ${byOwner}`);
        saveJobRecord(j);
        linked++;
      });
    });
    return { made, linked };
  }

  /* ---------- documents --------------------------------------------
     An issued document is FROZEN: the HTML it rendered to is stored
     with it. What the customer opens in six months is exactly what was
     sent, whatever has changed since — the rate card, the terms, the
     logo, this code. A document that can quietly re-render is worth
     nothing if a price is ever disputed.

     A wrong document is never edited. It is voided and replaced by a
     new number that says what it replaces, the same way a contractor
     job order is. */

  /* Each type counts up on its own and never resets. Worked out from
     what exists rather than a stored counter, so two people issuing at
     once can't be handed the same number. */
  /* Document numbers come from the highest already used — but reading
     that off the documents in memory alone is not enough. Saves are
     batched, so a reload a moment after issuing one could load a set
     that did not have it yet and hand out the same number again. That
     is how J-1023 ended up with three different estimates all called
     EST-0010, and a number appearing twice on two different customers'
     paperwork is not a cosmetic problem.

     So the highest number issued is also kept in the business record,
     which never goes backwards. If a document fails to save but the
     counter does, the next one skips a number — harmless. The other
     way round is the one that matters. */
  function nextDocNo(type, extra = []) {
    const prefix = Docs.TYPES[type].prefix;
    const all = documents.concat(extra).filter(d => d.type === type);
    const seen = all.reduce((m, d) => Math.max(m, Number(String(d.no).replace(/\D/g, '')) || 0), 0);
    business.docNo = business.docNo || {};
    const next = Math.max(seen, Number(business.docNo[prefix]) || 0) + 1;
    business.docNo[prefix] = next;
    saveBusiness();
    return prefix + '-' + String(next).padStart(4, '0');
  }

  /* Two live documents sharing a number, which the bug above could
     leave behind. The panel says so rather than letting it go out. */
  function duplicateNos(jobId) {
    const seen = {}, dupes = new Set();
    liveDocs(jobId).forEach(d => {
      if (seen[d.no]) dupes.add(d.no); else seen[d.no] = 1;
    });
    return [...dupes];
  }

  /* Deleting a job leaves its documents in storage on purpose: an
     invoice or a receipt that has been out to a customer is a record,
     and deleting the job it hung off should not destroy it. But they
     must never surface on a live job again — a deleted job's paperwork
     once turned up on a new job that happened to take the same id,
     showing twelve documents and $2,482 belonging to nobody. The
     orphan mark is what keeps them out. */
  const docsFor = jobId => documents
    .filter(d => d.jobId === jobId && !d.orphanedFrom)
    .sort((a, b) => String(a.issuedAt).localeCompare(String(b.issuedAt)));
  const liveDocs = jobId => docsFor(jobId).filter(d => d.status !== 'voided');
  const latestDoc = (jobId, type) => liveDocs(jobId).filter(d => d.type === type).pop() || null;
  const getDocument = id => documents.find(d => d.id === id) || null;

  /* A random token long enough that guessing one is not a strategy, and
     a 4-digit code sent by a different channel. The token is the real
     secret; the code is there so a forwarded link alone is not enough.
     Attempts are counted and the page locks — a 4-digit code with
     unlimited guesses is not a second factor. */
  function randomToken() {
    const bytes = new Uint8Array(16);
    (globalThis.crypto || {}).getRandomValues
      ? crypto.getRandomValues(bytes)
      : bytes.forEach((_, i) => { bytes[i] = Math.floor(Math.random() * 256); });
    return Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 22);
  }
  function randomCode() {
    const n = (globalThis.crypto || {}).getRandomValues
      ? crypto.getRandomValues(new Uint32Array(1))[0]
      : Math.floor(Math.random() * 4294967296);
    return String(n % 10000).padStart(4, '0');
  }
  function ensurePortal(j) {
    if (!j.portal || !j.portal.token) {
      j.portal = { token: randomToken(), code: randomCode(), codeSetAt: new Date().toISOString() };
    }
    if (j.portal.tries == null) j.portal.tries = 0;
    return j.portal;
  }

  /* What the customer owes and when, as a schedule rather than prose,
     so the quote, the invoices and the portal all agree. */
  function paymentPlan(jobOrId) {
    const job = typeof jobOrId === 'string' ? getJob(jobOrId) : jobOrId;
    if (!job) return { total: 0, dated: false, schedule: [], sentence: '', warning: '' };
    const total = customerPrice(jobCost(job), job);

    /* No date yet, so there are no due dates — only the rule. Said as
       the rule rather than with invented dates, which would be worse
       than saying nothing. */
    if (!job.cust.moveDate) {
      if (total <= 500) {
        return { total, dated: false,
          schedule: [{ key: 'full', what: 'Full payment', amount: total, due: null }],
          sentence: 'Jobs of $500 or less are paid in full two days before the job.',
          warning: 'Payment is due two days before the job, once we have a date.' };
      }
      const half = Math.round(total / 2);
      return { total, dated: false,
        schedule: [
          { key: 'deposit', what: '50% deposit', amount: half, due: null },
          { key: 'balance', what: 'Balance', amount: total - half, due: null }
        ],
        sentence: 'Jobs over $500 are a 50% deposit three business days before the job, with the balance 14 days after.',
        warning: 'The deposit is due three business days before the job, once we have a date.' };
    }

    const t = paymentTerms(job);
    if (t.kind === 'Full payment') {
      return {
        total, dated: true,
        schedule: [{ key: 'full', what: 'Full payment', amount: t.amount, due: isoDate(t.due) }],
        sentence: `Jobs of $500 or less are paid in full two days before the job. On this job that is $${fmtMoney(t.amount).replace('$', '')} on ${fmtDate(isoDate(t.due))}.`,
        warning: 'Payment is due two days before the job. If it has not arrived by then the job cannot go ahead.'
      };
    }
    return {
      total, dated: true,
      schedule: [
        { key: 'deposit', what: '50% deposit', amount: t.amount, due: isoDate(t.due) },
        { key: 'balance', what: 'Balance', amount: t.balance, due: isoDate(t.balanceDue) }
      ],
      sentence: `Jobs over $500 are a 50% deposit three business days before the job, with the balance 14 days after. On this job that is $${fmtMoney(t.amount).replace('$', '')} on ${fmtDate(isoDate(t.due))} and $${fmtMoney(t.balance).replace('$', '')} on ${fmtDate(isoDate(t.balanceDue))}.`,
      warning: 'The deposit is due three business days before the job. If it has not arrived by then the job cannot go ahead — we would rather tell you early than send contractors to a job we cannot pay for.'
    };
  }

  const paidTotal = jobId => (getJob(jobId)?.payments || [])
    .reduce((t, p) => t + Number(p.amount || 0), 0);

  /* What a job is still owed — the one definition, used everywhere.
     It existed in three places and two of them were wrong: they took
     the price less what was paid, and refunds are stored as negative
     payments, so a refund pushed the "owing" figure straight back up
     by the amount you had just sent back. Refund $100 on a fully paid
     $350 job and the panel claimed $100 was still owing and refused
     to let you sign it off.

     Credits come off the price, because a credit note means the job
     was worth less, not that the customer underpaid. And a balance
     you have explicitly settled is zero regardless: sometimes you
     agree something that no formula will arrive at. */
  function owingOn(jobOrId) {
    const j = typeof jobOrId === 'string' ? getJob(jobOrId) : jobOrId;
    if (!j) return 0;
    if (j.settled) return 0;
    /* A cancelled job is worth what was kept, not what it would have
       been — that is already how it goes into the accounts. Carrying
       on to chase the balance of a job that is not happening
       contradicts the same panel's own figures: it offered to chase
       $273 on a cancelled job whose income it had just recorded as
       $273. Nothing is owed on a job nobody is doing. */
    if (j.status === 'cancelled') return 0;
    return rawOwing(j);
  }

  /* The same sum ignoring a settlement, so the panel can say what was
     written off rather than just showing zero. */
  function rawOwing(j) {
    return Math.max(0, paymentPlan(j).total - jobCredits(j) - paidTotal(j.id));
  }

  /* ---------- a cancelled job still has money in it -------------------
     A cancelled job used to drop out of the accounts entirely. That is
     wrong in both directions: the deposit you keep is income, and a
     contractor who had already accepted the order is still owed
     something, which is often a cancellation fee rather than the full
     amount. Dropping the job hid real income and a real debt at once.

     What you KEPT is the net of the payments — a refund is a negative
     payment, so this is already what did not go back. */
  const retained = j => Math.max(0, paidTotal(j.id));

  /* What one accepted job order costs you. While the job is live that
     is its section cost. Once the job is cancelled it is whatever you
     settled with that contractor: nothing if they stood down, a fee if
     they charged one, or the full amount if they are holding you to it.
     Undecided counts as the full amount, because assuming a debt away
     is the expensive mistake. */
  function poOwed(j, p) {
    const sec = j.sections[p.key];
    /* Your own time is never owed to anybody. The P&L has counted US
       labour as partner profit since Dan's spec; the payables side had
       not caught up, so a $150 job order to US showed $150 owed when
       $90 of van hire was the only money that would ever leave. The
       split is the same one the profit figures use. */
    const full = sec ? sectionSplit(sec).pass : 0;
    if (j.status !== 'cancelled') return full;
    const s = p.standDown;
    if (!s) return full;
    if (s.outcome === 'stood_down') return 0;
    if (s.outcome === 'fee') return Math.max(0, Number(s.fee) || 0);
    return full;
  }

  /* What has actually gone out to a contractor on this order. Kept as
     a list rather than a flag, because storage is billed monthly and a
     single order gets paid several times over a summer. */
  const poPaid = (j, p) => (p.paid || [])
    .reduce((t, x) => t + (Number(x.amount) || 0), 0);

  /* What is still to pay. Storage can run longer than the order was
     written for, so paying more than the order is legitimate and shows
     as nothing outstanding rather than a negative. */
  const poLeft = (j, p) => Math.max(0, poOwed(j, p) - poPaid(j, p));

  /* The rate item a frozen line came from. Ids survive, so that is the
     first try; a renamed or re-created item is matched on name and
     section instead. Only the CATEGORY is ever taken from here — the
     rate stays as the job locked it. */
  function cardItemFor(sec, iid, f) {
    return getRateItem(sec.contractorId, iid)
      || ((getContractor(sec.contractorId) || {}).items || [])
           .find(i => i.name === f.name && i.section === f.section)
      || null;
  }

  const cancelledCost = j => livePos(j)
    .filter(p => p.status === 'accepted' || p.status === 'done')
    .reduce((t, p) => t + poOwed(j, p), 0);

  /* Whether every accepted order on a cancelled job has been settled
     one way or the other, so the panel can nag about the ones that
     have not. */
  const standDownPending = j => j.status === 'cancelled' && livePos(j)
    .filter(p => (p.status === 'accepted' || p.status === 'done') && !p.standDown).length;

  /* The snapshot a document renders from. Everything the template needs
     is read here, once, and never again. */
  function buildCtx(job, type, opts, byOwner) {
    const cust = job.custId ? getCustomer(job.custId) : null;
    const plan = paymentPlan(job);
    const nameParts = String(job.cust.name || '').trim().split(/\s+/);
    return Object.assign({
      type,
      no: opts.no,
      issued: isoDate(new Date()),
      issuedBy: byOwner,
      issuedByTitle: TITLES[byOwner] || '',
      issuedVerb: type === 'invoice' || type === 'receipt' ? 'Issued by' : 'Prepared by',
      termsVersion: business.termsVersion,
      business: effectiveBusiness(),
      customer: {
        name: job.cust.name,
        surname: nameParts.length > 1 ? nameParts[nameParts.length - 1] : nameParts[0],
        email: (cust && cust.email) || job.cust.email || '',
        phone: (cust && cust.phone) || job.cust.phone || ''
      },
      job: { id: job.id, address: job.cust.address, date: job.cust.moveDate },
      seen: !!(job.cust.address && job.cust.moveDate),
      services: itemiseJob(job),
      /* Which of the five shapes this document takes. Frozen with the
         rest of the snapshot, so reprinting an estimate issued as a
         scope of works does not quietly turn it into packages because
         the job's preference moved on since. */
      format: Docs.FORMATS[opts.format] ? opts.format
        : (Docs.FORMATS[job.docFormat] ? job.docFormat : Docs.DEFAULT_FORMAT),
      total: plan.total,
      payment: plan,
      voided: false
    }, opts.ctx || {});
  }

  /* Every line the customer is paying for, with its own price.
     The customer's price for a line is its cost plus the margin. Those
     round individually, and rounded parts do not have to add up to a
     rounded whole — so the leftover cent or two is pushed onto the
     largest line. The lines then always sum to the figure at the
     bottom, which is the first thing anyone checks. */
  function itemiseJob(job) {
    const rows = [];
    Object.entries(job.sections).forEach(([k, sec]) => {
      Object.entries(sec.lines).forEach(([iid, q]) => {
        const i = lineItem(sec, iid);
        if (!i || !q) return;
        rows.push({ key: k,
          /* The customer's name for the line, falling back to the rate
             card's. This is the only place a document gets a line name
             from, so a supplier name left on the rate card for Dan's
             own sake cannot leak onto a quote. */
          name: i.shown || i.name,
          /* Kept so the panel's own screens can still show which
             supplier a line belongs to. Nothing customer-facing reads
             it. */
          internalName: i.name,
          qty: q, hourly: i.type === 'hourly',
          fixed: isFixedLine(i), own: isOneOff(i) ? oneOffComm(i) : null,
          /* A one-off is not part of anyone's package — it is a skip,
             a locksmith, a figure agreed on the phone. The formats
             that fold detail into a package price keep this one
             priced, because hiding a number the customer was told is
             how an argument starts. */
          oneoff: isOneOff(i),
          /* Both come off the frozen line, not the live rate card, so
             a document reprinted in six months says what it said when
             it went out. */
          desc: i.desc || '', attendance: !!i.attendance,
          unit: i.unit || '',
          cost: q * i.rate, amount: 0 });
      });
    });

    const total = customerPrice(rows.reduce((t, r) => t + r.cost, 0), job);
    rows.forEach(r => {
      r.amount = r.fixed ? r.cost
        : Math.round(r.cost * (1 + (r.own !== null ? r.own : jobCommission(job))));
    });
    /* The leftover cent or two goes onto the largest line, but never
       onto a one-off — a fixed one is the exact price you typed and may
       have been agreed out loud, and one with its own rate has already
       been rounded at that rate. */
    const movable = rows.filter(r => !r.fixed && r.own === null);
    const drift = total - rows.reduce((t, r) => t + r.amount, 0);
    if (drift && movable.length) {
      const biggest = movable.reduce((a, b) => (b.amount > a.amount ? b : a), movable[0]);
      biggest.amount += drift;
    }

    return Object.entries(job.sections).map(([k, sec]) => {
      const items = rows.filter(r => r.key === k);
      return {
        name: sectionLabel(k),
        when: job.cust.moveDate ? fmtDate(job.cust.moveDate) : '',
        items,
        // sec.notes is written for the contractor ("keys with the
        // tenant", "dog on site") and has no business on a customer
        // document, so it is deliberately not carried through.
        detail: items.map(i => i.name).join('. ') || 'As discussed at the walk-through.'
      };
    });
  }

  /* The priced lines a given format would print, for the chooser —
     built from this job's real numbers, because a made-up example
     cannot show what the choice does to the job in front of you.
     Nothing is stored and no document number is taken. */
  function formatSample(jobId, format) {
    const job = getJob(jobId);
    if (!job || !Docs.FORMATS[format]) return null;
    const plan = paymentPlan(job);
    const ctx = buildCtx(job, 'estimate', { no: '—', format }, 'preview');
    /* `services` is the priced rows exactly as the document sees them,
       so a preview and a test can check what a line is CALLED without
       re-deriving it and getting a different answer than the renderer
       would. */
    return { html: Docs.sampleTable(ctx), total: ctx.total, plan,
      services: ctx.services };
  }

  /* Issue: build the snapshot, render it, freeze it, store it. */
  function issueDocument(jobId, type, byOwner, extra = {}) {
    const job = getJob(jobId);
    if (!job) return { error: 'That job no longer exists.' };
    if (!Docs.TYPES[type]) return { error: 'Unknown document type.' };
    /* An estimate goes out before you have been to the property, so it
       asks for nothing but a name and a price. A quote is the firm
       document and an invoice asks for money, so those do need to say
       which property and which day. */
    if (type !== 'estimate') {
      if (!job.cust.address) return { error: 'A ' + type + ' needs the address. Add it with Edit details.' };
      if (!job.cust.moveDate) return { error: 'A ' + type + ' needs the move-out date. Add it with Edit details.' };
    }
    if (!String(job.cust.name || '').trim()) return { error: 'The job needs a customer name.' };
    if (type !== 'receipt' && !jobCost(job)) {
      return { error: 'Nothing is priced yet, so there is nothing to put on a document.' };
    }
    if ((type === 'invoice' || type === 'receipt') && !(business.bank.accountName && business.bank.accountNumber)) {
      return { error: 'Add the bank account under Settings first — an invoice without it cannot be paid.' };
    }

    ensurePortal(job);
    const no = nextDocNo(type);
    const plan = paymentPlan(job);
    /* The format chosen for this document sticks to the job, so the
       next one on the same customer comes up the same way — a property
       manager who got a scope of works does not get packages next. */
    if (extra.format && Docs.FORMATS[extra.format] &&
        Docs.FORMATTABLE.includes(type)) job.docFormat = extra.format;
    const ctx = buildCtx(job, type, { no, format: extra.format,
      ctx: documentExtras(job, type, plan, extra) }, byOwner);
    // Frozen means frozen: the stylesheet travels with the document,
    // so it still renders exactly like this when docs.js has moved on.
    const html = '<style>' + Docs.CSS + '</style>' + Docs.render(type, ctx);

    const doc = {
      id: 'D-' + Date.now().toString(36) + '-' + rid(),
      no, type, jobId, custId: job.custId || null,
      status: 'issued',
      issuedAt: new Date().toISOString(),
      issuedOn: ctx.issued,
      issuedBy: byOwner,
      total: ctx.total,
      amountDue: ctx.amountDue != null ? ctx.amountDue : ctx.total,
      dueDate: ctx.dueDate || null,
      validUntil: ctx.validUntil || null,
      instalment: extra.instalment || null,
      replaces: extra.replaces || null,
      html
    };
    documents.unshift(doc);
    saveDocument(doc);
    job.log.push(`${no} issued by ${byOwner}` + (extra.replaces ? `, replacing ${extra.replaces}` : ''));

    /* Issuing the document IS the thing the stage was recording, so
       the stage follows it. Otherwise you do the same job twice: send
       the quote, then separately remember to tick "quote sent". Only
       ever forwards, and never past a stage that means something else
       has happened (accepted, paid). */
    const was = job.stage;
    // An estimate moves nothing. It is a courtesy document, issued
    // whenever the customer asks for the itemised version, and most
    // never do.
    if (type === 'quote' && job.stage < 2) job.stage = 2;
    // Invoicing only follows acceptance. Issuing one earlier must not
    // jump the job past Accepted, which has not happened yet.
    if (type === 'invoice' && job.stage === 3) job.stage = 4;
    if (job.stage !== was) job.log.push(`Moved to ${STAGES[job.stage]} by issuing ${no}`);

    saveJobRecord(job);
    return { document: doc, stageMoved: job.stage !== was };
  }

  /* The per-type fields the shared snapshot doesn't cover. */
  function documentExtras(job, type, plan, extra) {
    const q = latestDoc(job.id, 'quote');
    const paid = paidTotal(job.id);
    if (type === 'estimate' || type === 'quote') {
      return { validUntil: isoDate(addDays(new Date(), business.quoteValidDays)), portalUrl: portalUrl(job) };
    }
    if (type === 'invoice') {
      const inst = plan.schedule.find(s => s.key === (extra.instalment || 'deposit')) || plan.schedule[0];
      const others = plan.schedule.filter(s => s.key !== inst.key);
      const notYetDue = others.filter(s => !isInstalmentPaid(job, s.key)).reduce((t, s) => t + s.amount, 0);
      return {
        quoteNo: q ? q.no : null,
        /* Slicing the ISO string gave the UTC day, so a customer who
           accepted at 11am here saw yesterday's date on their own
           acceptance, printed on the invoice. */
        acceptedOn: (getAcceptance(job.id) || {}).at
          ? isoDate(new Date(getAcceptance(job.id).at)) : null,
        instalmentLabel: plan.schedule.length > 1
          ? (inst.key === 'deposit' ? 'DEPOSIT · 1 OF 2' : 'BALANCE · 2 OF 2') : 'DUE IN FULL',
        amountDue: inst.amount,
        dueDate: inst.due,
        alreadyPaid: paid || 0,
        notYetDue,
        balanceDue: (plan.schedule.find(s => s.key === 'balance') || {}).due || null
      };
    }
    if (type === 'credit') {
      const invc = latestDoc(job.id, 'invoice');
      const paidGross = Number(extra.paidGross || 0);
      const netPaid = Number(extra.netPaid || 0);
      return {
        invoiceNo: invc ? invc.no : null,
        refunded: Number(extra.refunded || 0),
        refundedOn: extra.refundedOn || isoDate(new Date()),
        method: extra.method || 'Bank transfer',
        reasonLabel: extra.reasonLabel || 'Refund',
        why: extra.why || '',
        reducesSupply: !!extra.reducesSupply,
        paidGross, netPaid,
        /* What is left owing after the credit. Negative would mean we
           still hold money that is theirs, which the renderer shows as
           "net paid" instead. */
        stillOwing: Math.max(0, plan.total - jobCredits(job) - (paidGross - Number(extra.refunded || 0)))
      };
    }

    // receipt
    const inv = extra.invoiceNo ? documents.find(d => d.no === extra.invoiceNo) : latestDoc(job.id, 'invoice');
    return {
      invoiceNo: inv ? inv.no : null,
      received: Number(extra.received || 0),
      receivedOn: extra.receivedOn || isoDate(new Date()),
      method: extra.method || 'Bank transfer',
      forWhat: extra.forWhat || 'Payment',
      paidToDate: paid,
      /* Credits off, same as everywhere else — a receipt issued after a
         credit note must not tell the customer they still owe what was
         credited back to them. */
      outstanding: Math.max(0, plan.total - jobCredits(job) - paid),
      balanceDue: (plan.schedule.find(s => s.key === 'balance') || {}).due || null
    };
  }

  /* Paid-ness is decided by money, not by matching labels. A $400 job has a
     single "full" instalment while the invoice may be stamped "deposit", and
     labels drift when a job is re-priced — the dollars never do. An instalment
     counts as paid once the payments cover it and everything before it. */
  function isInstalmentPaid(job, key) {
    const j = typeof job === 'string' ? getJob(job) : job;
    if (!j) return false;
    const plan = paymentPlan(j);
    /* Credits count towards the instalment, because the instalment is
       what they owe and a credit note says they owe less. Without this
       a refund made the payment they had already made look unpaid:
       $328 in, $164 credited back, and the panel asked for the $328
       again with "Was due" in red beside it. */
    const paid = (j.payments || []).reduce((t, p) => t + Number(p.amount || 0), 0)
      + jobCredits(j);
    const idx = plan.schedule.findIndex(s => s.key === key);
    if (idx < 0) return paid + 0.005 >= plan.total && plan.total > 0;
    const needed = plan.schedule.slice(0, idx + 1)
      .reduce((t, s) => t + Number(s.amount || 0), 0);
    return paid + 0.005 >= needed;
  }

  function portalUrl(job) {
    const p = ensurePortal(job);
    const origin = (typeof location !== 'undefined' && location.origin) || 'https://flatoutnz.co.nz';
    return `${origin}/j/#${p.token}`;
  }

  /* =================================================================
     PUBLIC API
     ================================================================= */
  return {
    SERVICES, SERVICE_KEYS, EXTRAS_KEY, sectionLabel,
    OWNERS, TITLES, MARGIN, ACCESS_ITEMS, STAGES,
    COMMISSION_CHOICES, jobCommission,
    SIGNOFF_CHECKS, PAYMENT_TERMS, ALERT_TYPES,
    today: () => new Date(),
    addBusinessDays, addDays, parseDate, isoDate,

    /* ---- startup ------------------------------------------------- */
    isReady: () => ready,
    onSaveState(fn) { saveListener = fn; },
    onAlert(fn) { alertListener = fn; },

    async init() {
      // Seed on first ever run (no-op afterwards), then load everything.
      await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'seed' })
      }).catch(() => {});

      const res = await fetch(API + '?action=load');
      if (signedOut(res)) return;
      if (!res.ok) throw new Error('Could not load the panel data (HTTP ' + res.status + ')');
      const d = await res.json();
      if (d.error) throw new Error(d.error);

      contractors = d.contractors || [];
      customers = (d.customers || []).sort((a, b) => a.name.localeCompare(b.name));
      documents = (d.documents || []).sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)));
      acceptances = d.acceptances || [];
      enquiries = d.enquiries || [];
      portalGates = d.portals || [];
      jobs = (d.jobs || []).map(migrateJob)
        .sort((a, b) => String(b.id).localeCompare(String(a.id)));
      templates = d.templates || [];
      expenses = (d.expenses || []).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      trips = (d.trips || []).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      assets = (d.assets || []).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      hoursLog = (d.hours || []).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      movements = (d.movements || []).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      agencies = (d.agencies || []).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      properties = (d.properties || []).sort((a, b) => String(a.address).localeCompare(String(b.address)));
      clients = (d.clients || []).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (d.users && d.users.length) {
        const extra = d.users.filter(u => OWNERS.indexOf(u.name) === -1);
        users = users.filter(u => OWNERS.indexOf(u.name) !== -1).concat(extra);
      }
      alerts = (d.alerts || []).sort((a, b) => String(b.id).localeCompare(String(a.id)));
      alertSettings = d.settings || {};
      business = Object.assign({}, BUSINESS_DEFAULTS, d.business || {},
        { bank: Object.assign({}, BUSINESS_DEFAULTS.bank, (d.business || {}).bank) });
      OWNERS.forEach(o => {
        if (!alertSettings[o]) {
          alertSettings[o] = { types: { accept: true, pay: true, decline: true, silent: true, done: true, caccept: false }, mineOnly: false };
        }
      });
      ready = true;
      reportSave();
      return true;
    },

    /* ---- enquiries ------------------------------------------------
       Posted in by the quote form's Apps Script as the sheet row it
       wrote. One drops off the list once a job carries its reference
       or someone dismisses it. Turning one into a job goes through the
       same reader as pasting a row, so there is one parser, not two. */
    listEnquiries: () => {
      const refs = new Set(jobs.map(j => j.cust && j.cust.ref).filter(Boolean));
      return enquiries
        .filter(e => e && !e.dismissed && !refs.has(e.id))
        .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
    },
    getEnquiry: id => enquiries.find(e => e.id === id) || null,
    enquiryAsPaste(id) {
      const e = enquiries.find(x => x.id === id);
      if (!e) return { error: 'That enquiry is no longer here.' };
      const parsed = parseSheetRow(e.row.join('\t'), e.kind);
      return parsed.error ? parsed : { parsed, kind: e.kind };
    },
    dismissEnquiry(id, byOwner) {
      const e = enquiries.find(x => x.id === id);
      if (!e) return { error: 'That enquiry is no longer here.' };
      e.dismissed = true; e.dismissedBy = byOwner; e.dismissedAt = new Date().toISOString();
      queueSave('enquiry', e.id, e);
      return { ok: true };
    },
    bookVisit() { return null; },

    /* ---- customers ----------------------------------------------- */
    listCustomers: () => customers.slice().sort((a, b) => a.name.localeCompare(b.name)),
    getCustomer, customerJobs, findCustomerByContact, phoneKey, emailKey,
    pickPhone, pickEmail,

    /* How many jobs they have had with us, and which. Shown on the job
       page so a returning customer is obvious while you are pricing. */
    customerHistory(custId, exceptJobId) {
      const all = customerJobs(custId)
        .filter(j => j.status !== 'cancelled')
        .sort((a, b) => String(b.id).localeCompare(String(a.id)));
      return { count: all.length, previous: all.filter(j => j.id !== exceptJobId) };
    },

    /* Another job at the same address. Flagged, never linked: it is
       usually two flatmates booking separately, and occasionally a
       whole-flat job that got entered twice. */
    jobsAtAddress(address, exceptJobId) {
      const a = String(address || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (a.length < 8) return [];
      return jobs.filter(j => j.id !== exceptJobId &&
        String(j.cust.address || '').toLowerCase().replace(/[^a-z0-9]/g, '') === a);
    },

    createCustomer(fields, byOwner) {
      const c = newCustomerRecord(fields);
      if (!c.name) return { error: 'A customer needs a name.' };
      customers.push(c);
      saveCustomer(c);
      return { customer: c, by: byOwner };
    },

    /* Writes through to every job of theirs, and says which. */
    updateCustomer(id, fields, byOwner) {
      const c = getCustomer(id);
      if (!c) return { error: 'That customer no longer exists.' };
      if (!String(fields.name || '').trim()) return { error: 'A customer needs a name.' };
      const clash = findCustomerByContact(fields.phone, fields.email, id);
      c.name = String(fields.name).trim();
      c.phone = String(fields.phone || '').trim();
      c.email = String(fields.email || '').trim();
      c.contact = fields.contact === 'Email' ? 'Email' : 'Text';
      c.notes = String(fields.notes || '').trim();
      /* Only touched when it is actually passed. The customer edit form
         does not carry a role field, and a save from there must not
         wipe what a walk-through recorded. */
      if (fields.role !== undefined) c.role = String(fields.role || '').trim().slice(0, 40);
      saveCustomer(c);
      const touched = syncJobsToCustomer(c, byOwner);
      return { customer: c, jobs: touched, clash };
    },

    /* Two records, one person. Jobs follow, and the notes are kept
       rather than thrown away. Deleting a customer is deliberately not
       possible — a job pointing at a record that has gone is exactly
       the kind of thing that breaks a page. */
    mergeCustomers(fromId, intoId, byOwner) {
      const from = getCustomer(fromId), into = getCustomer(intoId);
      if (!from || !into) return { error: 'One of those customers no longer exists.' };
      if (fromId === intoId) return { error: 'That is the same customer.' };
      const moved = customerJobs(fromId).map(j => j.id);
      if (!into.phone && from.phone) into.phone = from.phone;
      if (!into.email && from.email) into.email = from.email;
      if (from.notes) into.notes = [into.notes, `(merged from ${from.name}) ${from.notes}`].filter(Boolean).join('\n');
      customerJobs(fromId).forEach(j => {
        j.custId = intoId;
        j.log.push(`Moved to customer ${into.name} by ${byOwner}`);
      });
      customers = customers.filter(c => c.id !== fromId);
      saveCustomer(into);
      syncJobsToCustomer(into, byOwner);
      customerJobs(intoId).forEach(saveJobRecord);
      removeRecord('customer', fromId);
      return { customer: into, moved };
    },

    /* ---- one-off: build customers from jobs entered before this --- */
    customerMigrationPlan: planCustomerMigration,
    needsCustomerMigration: () => jobs.some(j => !j.custId),
    runCustomerMigration,

    /* ---- jobs ---------------------------------------------------- */
    listJobs: () => jobs.slice(),
    getJob, livePos, findPo,

    saveJob(draft, byOwner) {
      const sections = {};
      Object.entries(draft.sections).forEach(([k, s]) => {
        if (Object.keys(s.lines).length) sections[k] = s;
      });
      const id = nextJobId();
      const job = { id, schema: SCHEMA, owner: byOwner, stage: 1, status: 'active',
        preparedBy: byOwner, cust: draft.cust, sections, pos: [], notes: [],
        commission: jobCommission(draft),
        log: [`Walk-through saved by ${byOwner}`] };
      if (jobCommission(draft) !== MARGIN) {
        job.log.push(`Commission set to ${Math.round(jobCommission(draft) * 1000) / 10}% during the walk-through`);
      }
      attachCustomer(job, draft.custId, byOwner);
      attachProperty(job, draft.propertyId, byOwner);
      jobs.unshift(job);
      saveJobRecord(job);
      return id;
    },

    /* A job entered from a quote request, before anyone has been to the
       property. Stage 0, nothing owed, nothing to do until you visit. */
    createJob(cust, byOwner, services = [], custId) {
      const id = nextJobId();
      const sections = {};
      services.forEach(k => { sections[k] = this.newSection(k); });
      const job = { id, schema: SCHEMA, owner: byOwner, stage: 0, status: 'active',
        preparedBy: byOwner, cust, sections, pos: [], notes: [],
        log: [`Job created by ${byOwner}`] };
      attachCustomer(job, custId, byOwner);
      const prop = attachProperty(job, null, byOwner);
      /* What this flat always needs, opened up for you. Sections only —
         no quantities and no prices, because the standing scope records
         what the place needs, not what it costs. You still walk through
         it and price it like any other job. */
      const always = (prop && prop.standing && prop.standing.sections) || [];
      const added = always.filter(k => SERVICES[k] && !sections[k]);
      added.forEach(k => { sections[k] = this.newSection(k); });
      if (added.length) {
        job.log.push('Opened ' + added.map(k => SERVICES[k]).join(' and ')
          + ', which this address always needs'
          + (prop.standing.notes ? ' — ' + prop.standing.notes : ''));
      }
      jobs.unshift(job);
      saveJobRecord(job);
      return job;
    },

    /* Save whatever has been priced so far on an existing job, without
       moving it along. Lets a walk-through be done in pieces. */
    saveScope(jobId, sections, byOwner, commission) {
      const j = getJob(jobId);
      if (!j) return null;
      /* The commission is set while pricing, so it is saved with the
         scope. Still refused once a quote is out — the customer has the
         number by then. */
      if (typeof commission === 'number' && isFinite(commission)
          && commission >= 0 && commission <= 1
          && !(j.pricedAt && j.stage >= 2)) {
        const was = jobCommission(j);
        if (Math.abs(was - commission) > 1e-9) {
          j.commission = commission;
          const pct = n => (Math.round(n * 1000) / 10) + '%';
          j.log.push(`Commission changed from ${pct(was)} to ${pct(commission)} by ${byOwner}`);
        }
      }
      /* Normalised on the way in. The walk-through screen always sends
         every field, so this looked unnecessary — until a section
         arrived without `photos` and the whole jobs list went to the
         error card, because two places read `s.photos.length` straight.
         Guarding each reader is a game of whack-a-mole; the records
         themselves are the right place to be sure. */
      const kept = {};
      Object.entries(sections).forEach(([k, sec]) => {
        kept[k] = Object.assign({}, sec, {
          lines: sec.lines || {},
          frozen: sec.frozen || (j.sections[k] && j.sections[k].frozen) || {},
          access: Array.isArray(sec.access) ? sec.access : [],
          photos: Array.isArray(sec.photos) ? sec.photos : [],
          notes: sec.notes || ''
        });
      });
      j.sections = kept;
      if (j.pricedAt) freezeJob(j, true);
      const priced = Object.values(kept).some(sec => Object.keys(sec.lines).length);
      if (priced && j.stage === 0) {
        j.stage = 1;
        j.log.push(`Scoped and priced by ${byOwner}`);
      } else {
        j.log.push(`Scope updated by ${byOwner}`);
      }
      saveJobRecord(j);
      return j;
    },

    /* ---- lost or cancelled --------------------------------------
       Kept, not deleted: you still want the record and the reason.
       Dropped out of the pipeline counts and the attention list. */
    setJobStatus(id, status, reason, byOwner) {
      const j = getJob(id);
      if (!j) return null;
      j.status = status;
      j.statusReason = reason || '';
      j.log.push(status === 'active'
        ? `Reopened by ${byOwner}`
        : `Marked ${JOB_STATUS[status].toLowerCase()} by ${byOwner}${reason ? ': ' + reason : ''}`);
      /* Reopening undoes the stand-down decisions: the orders are live
         again, so what you owe goes back to the full amounts. */
      if (status === 'active') (j.pos || []).forEach(p => { delete p.standDown; });
      saveJobRecord(j);
      return j;
    },

    /* What each accepted job order costs you, job by job and order by
       order, for the screens that have to show it. */
    orderOwed: (jobId, poNo) => {
      const j = getJob(jobId); if (!j) return 0;
      const p = findPo(j, poNo); return p ? poOwed(j, p) : 0;
    },
    retained: jobId => { const j = getJob(jobId); return j ? retained(j) : 0; },
    cancelledCost: jobId => { const j = getJob(jobId); return j ? cancelledCost(j) : 0; },
    standDownPending: jobId => { const j = getJob(jobId); return j ? standDownPending(j) : 0; },

    /* Settle one accepted order on a cancelled job: they stood down,
       they charged a fee, or they are holding you to the full amount.
       Recorded per order, because two contractors on one job will not
       necessarily say the same thing. */
    settleOrder(jobId, poNo, outcome, fee, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const p = findPo(j, poNo);
      if (!p) return { error: 'That job order no longer exists.' };
      if (!['stood_down', 'fee', 'owed_full'].includes(outcome)) {
        return { error: 'Choose what the contractor is owed.' };
      }
      const amount = Number(fee);
      if (outcome === 'fee' && (!isFinite(amount) || amount <= 0)) {
        return { error: 'Enter the fee they charged.' };
      }
      const sec = j.sections[p.key];
      const full = sec ? sectionCost(sec) : 0;
      if (outcome === 'fee' && amount > full) {
        return { error: `A cancellation fee above the ${fmtMoney(full)} order itself needs checking — enter it as the full amount if that is right.` };
      }
      p.standDown = { outcome, fee: outcome === 'fee' ? amount : 0,
        at: new Date().toISOString(), by: byOwner };
      const c = getContractor(p.contractorId);
      const who = c ? c.name : 'the contractor';
      j.log.push(`${p.no}: ` + (outcome === 'stood_down'
        ? `${who} stood down, nothing owed`
        : outcome === 'fee'
          ? `${who} charged a ${fmtMoney(amount)} cancellation fee`
          : `${who} is owed the full ${fmtMoney(full)}`) + ` — recorded by ${byOwner}`);
      saveJobRecord(j);
      return { job: j, owed: poOwed(j, p) };
    },
    JOB_STATUS,
    parseSheetRow,

    /* ---- picking up the other owner's changes ---------------------
       Everything is loaded once at boot, so you and Rocky each work
       from your own copy and neither sees the other until a reload.
       This re-reads quietly and reports what moved, so the UI can say
       so rather than you finding out by overwriting something.

       It deliberately does not touch a record you have unsaved changes
       queued for: your own work in progress always wins, and the next
       poll picks the change up once your save has gone through. */
    async refresh() {
      if (pending.size) return { skipped: 'saving' };
      let d;
      try {
        const res = await fetch(API + '?action=load');
        if (signedOut(res)) return { skipped: 'signed-out' };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        d = await res.json();
        if (d.error) throw new Error(d.error);
      } catch (err) {
        return { error: err.message };
      }
      if (pending.size) return { skipped: 'saving' };   // a save started while we waited

      const before = new Map(jobs.map(j => [j.id, JSON.stringify(j)]));
      const fresh = (d.jobs || []).map(migrateJob)
        .sort((a, b) => String(b.id).localeCompare(String(a.id)));
      const changed = fresh.filter(j => before.has(j.id) && before.get(j.id) !== JSON.stringify(j)).map(j => j.id);
      const added = fresh.filter(j => !before.has(j.id)).map(j => j.id);

      const accBefore = acceptances.length;
      jobs = fresh;
      acceptances = d.acceptances || [];
      enquiries = d.enquiries || [];
      portalGates = d.portals || [];
      const newlyAccepted = acceptances.length > accBefore;
      contractors = d.contractors || contractors;
      customers = (d.customers || []).sort((a, b) => a.name.localeCompare(b.name));
      templates = d.templates || templates;
      if (d.expenses) expenses = d.expenses.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (d.trips) trips = d.trips.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (d.assets) assets = d.assets.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (d.hours) hoursLog = d.hours.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (d.movements) movements = d.movements.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      if (d.agencies) agencies = d.agencies.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (d.properties) properties = d.properties.sort((a, b) => String(a.address).localeCompare(String(b.address)));
      if (d.clients) clients = d.clients.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (d.users) {
        const extra = d.users.filter(u => OWNERS.indexOf(u.name) === -1);
        users = users.filter(u => OWNERS.indexOf(u.name) !== -1).concat(extra);
      }
      alerts = (d.alerts || []).sort((a, b) => String(b.id).localeCompare(String(a.id)));
      if (d.settings) alertSettings = d.settings;

      // An acceptance arriving is itself worth a redraw, even if the
      // job record did not change.
      return { changed, added, newlyAccepted,
        any: changed.length + added.length > 0 || newlyAccepted };
    },

    /* ---- what's on today -----------------------------------------
       One screen for the morning: the jobs happening, who is meant to
       be there, and what needs chasing before they are.
       Named daySheet, not today: Data.today() is the clock. */
    daySheet(forOwner, mineOnly = false) {
      const t = startOfDay(new Date());
      const todayIso = isoDate(t);
      const tomorrowIso = isoDate(addDays(t, 1));
      const mine = j => !mineOnly || j.owner === forOwner;
      const pick = iso => jobs
        .filter(j => j.status === 'active' && j.cust.moveDate === iso && mine(j))
        .sort((a, b) => String(a.cust.address).localeCompare(String(b.cust.address)))
        .map(j => ({
          job: j,
          crews: livePos(j)
            .filter(p => p.status !== 'replaced')
            .map(p => ({ no: p.no, status: p.status, section: SERVICES[p.key],
              name: getContractor(p.contractorId)?.name || 'Contractor removed',
              phone: getContractor(p.contractorId)?.phone || '' })),
          unconfirmed: livePos(j).filter(p => p.status === 'awaiting' || p.status === 'silent').length,
          notReady: j.stage < 6
        }));
      return { date: todayIso, today: pick(todayIso), tomorrow: pick(tomorrowIso) };
    },

    /* ---- going back a stage ---------------------------------------
       Stages only ever went forward, so one mis-click on "Paid" left
       you with no way back short of deleting the job and entering it
       again. Every step back is logged: this is a correction, and the
       record should show that it happened. */
    /* Setting the commission. Refused once the job is priced and a
       quote has gone out: the customer has a number, and this would
       change it silently. Re-price the job to move it deliberately. */
    setCommission(id, rate, byOwner) {
      const j = getJob(id);
      if (!j) return { error: 'No such job.' };
      const r = Number(rate);
      if (!isFinite(r) || r < 0 || r > 1) return { error: 'Enter a rate between 0% and 100%.' };
      if (j.pricedAt && j.stage >= 2) {
        return { error: 'This job is priced and quoted. Re-price it if the commission needs to move.' };
      }
      const was = jobCommission(j);
      if (Math.abs(was - r) < 1e-9) return { job: j };
      j.commission = r;
      const pct = n => (Math.round(n * 1000) / 10) + '%';
      j.log.push(`Commission changed from ${pct(was)} to ${pct(r)} by ${byOwner}`);
      saveJobRecord(j);
      return { job: j };
    },

    stepBack(id, byOwner) {
      const j = getJob(id);
      if (!j || j.stage <= 0) return { error: 'It is already at the start.' };
      const from = STAGES[j.stage], to = STAGES[j.stage - 1];
      j.stage -= 1;
      j.log.push(`Stage put back from ${from} to ${to} by ${byOwner}`);
      saveJobRecord(j);
      return { job: j, from, to };
    },

    /* What stepping back from here would undo, so it can be said out
       loud before it happens rather than discovered afterwards. */
    stepBackWarning(j) {
      if (j.stage === 6 && j.pos.length) {
        return 'The job orders you have already issued stay as they are — going back here does not unsend them.';
      }
      if (j.stage === 2 && j.pricedAt) {
        return 'Prices stay locked at the rates from when the quote went out. Re-price it if they need to move.';
      }
      if (j.stage === 6 || j.stage === 7) {
        return 'Contractor replies and sign-off tickings are kept.';
      }
      return '';
    },

    /* ---- editing a job after it exists ----------------------------
       Everything here was write-once until now, which meant a typo in
       an address or a customer moving their date could only be fixed by
       deleting the job and entering it again. */
    updateJobDetails(id, fields, byOwner) {
      const j = getJob(id);
      if (!j) return { error: 'That job no longer exists.' };
      // Both can legitimately be blank early on; the documents and the
      // job page say when they are missing rather than refusing.

      const changed = [];
      const set = (key, label, value) => {
        const was = j.cust[key] == null ? '' : String(j.cust[key]);
        const now = value == null ? '' : String(value);
        if (was === now) return;
        changed.push(`${label} ${was || 'blank'} → ${now || 'blank'}`);
        j.cust[key] = key === 'people' ? Number(value) || 0 : value;
      };
      set('address', 'address', String(fields.address).trim());
      set('ref', 'reference', String(fields.ref || '').trim() || '—');
      set('people', 'people', Number(fields.people) || 0);
      set('special', 'what they told us', String(fields.special || '').trim());

      const dateMoved = j.cust.moveDate !== fields.moveDate;
      const oldDate = j.cust.moveDate;
      if (dateMoved) {
        changed.push(`job date ${oldDate || 'unset'} → ${fields.moveDate}`);
        j.cust.moveDate = fields.moveDate;
      }

      if (!changed.length) return { job: j, changed: [], toldContractors: [] };
      j.log.push(`Details changed by ${byOwner}: ${changed.join('; ')}`);

      /* A date change is not just a label: it moves the payment dates,
         and any contractor already holding an order is holding the old
         one. The panel can't tell them, so it says who needs telling. */
      const toldContractors = dateMoved
        ? livePos(j).filter(p => p.status === 'awaiting' || p.status === 'accepted')
            .map(p => ({ no: p.no, name: getContractor(p.contractorId)?.name || 'Contractor removed' }))
        : [];
      if (toldContractors.length) {
        j.log.push(`Job orders ${toldContractors.map(c => c.no).join(', ')} still show ${oldDate} — contractors need telling`);
      }
      saveJobRecord(j);
      return { job: j, changed, dateMoved, oldDate, toldContractors };
    },

    /* ---- documents ------------------------------------------------ */
    DOC_TYPES: Docs.TYPES,
    duplicateNos,
    liveDocOf: (jobId, type) => latestDoc(jobId, type),
    listDocuments: jobId => (jobId ? docsFor(jobId) : documents.slice()),
    liveDocuments: liveDocs,
    latestDocument: latestDoc,
    getDocument,
    issueDocument,
    formatSample,
    paymentPlan,
    paidTotal,
    outstanding: owingOn,
    rawOutstanding: jobId => { const j = getJob(jobId); return j ? rawOwing(j) : 0; },
    settlement: jobId => (getJob(jobId) || {}).settled || null,

    /* Say that nothing more is owed on a job, whatever the arithmetic
       thinks. The honest cases: a refund you agreed in a conversation
       and the figures do not quite land on, a few dollars you are not
       going to chase, a balance written off. It is logged with who and
       when, because a balance disappearing with no name against it is
       the thing you cannot explain to each other later. */
    settleJob(jobId, byOwner, note) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const amount = rawOwing(j);
      j.settled = { at: new Date().toISOString(), by: byOwner, amount,
        note: String(note || '').slice(0, 200) };
      j.log.push(`Marked settled by ${byOwner}` +
        (amount ? ` — ${fmtMoney(amount)} written off` : ' — nothing was outstanding') +
        (note ? `: ${String(note).slice(0, 200)}` : ''));
      saveJobRecord(j);
      return { job: j, amount };
    },

    /* Undo it, because the button is one tap and a mistake should not
       need me to fix it. */
    unsettleJob(jobId, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      if (!j.settled) return { error: 'This job is not marked settled.' };
      delete j.settled;
      j.log.push(`Settlement undone by ${byOwner} — the balance is back`);
      saveJobRecord(j);
      return { job: j, owing: rawOwing(j) };
    },

    /* ---------- paying contractors ---------------------------------------
       Until this existed the panel said you owed a contractor the full
       amount for ever, however much had gone out, so "You owe
       contractors" was wrong the moment you paid anybody and there was
       no record of who had been paid.

       Several payments per order on purpose: storage is billed monthly
       against one order. One full payment is the same thing with a
       single entry. */
    payContractor(jobId, poNo, { amount, on, method, note } = {}, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const p = findPo(j, poNo);
      if (!p) return { error: 'That job order no longer exists.' };

      const amt = Math.round((Number(amount) || 0) * 100) / 100;
      if (!isFinite(amt) || amt <= 0) return { error: 'Enter an amount above $0.' };
      if (amt > 100000) return { error: 'That looks wrong. Enter it in dollars, not cents.' };

      /* Matched whole, not truncated: cutting a bad value down to ten
         characters is how nonsense gets accepted quietly. */
      const when = on ? String(on).trim() : isoDate(today());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(when)) return { error: 'Pick the date it went out.' };
      /* Checked by round trip, not by parsing alone: a Date rolls over,
         so 2026-13-45 parses happily into February and would be stored
         as a real date nobody typed. */
      const d = parseDate(when);
      if (!d || isoDate(d) !== when) return { error: 'That is not a real date.' };

      const how = ['Bank transfer', 'Cash', 'Other'].includes(method) ? method : 'Bank transfer';
      const owed = poOwed(j, p);
      const before = poPaid(j, p);

      p.paid = p.paid || [];
      p.paid.push({ id: 'cp' + rid(), amount: amt, on: when, method: how,
        by: byOwner, note: String(note || '').slice(0, 200) });

      const after = before + amt;
      const c = getContractor(p.contractorId);
      const who = c ? c.name : 'contractor';
      j.log.push(`${fmtMoney(amt)} paid to ${who} on ${p.no} by ${byOwner}` +
        (after >= owed && owed > 0 ? ' — paid in full' : owed > 0
          ? ` — ${fmtMoney(Math.max(0, owed - after))} still to go` : '') +
        (note ? `: ${String(note).slice(0, 200)}` : ''));
      saveJobRecord(j);
      return { job: j, po: p, paid: after, owed,
        left: poLeft(j, p),
        /* Flagged rather than refused: a storage order paid over several
           months legitimately exceeds what the order was written for. */
        over: after > owed ? Math.round((after - owed) * 100) / 100 : 0 };
    },

    /* One tap to record, one to take it back. */
    unpayContractor(jobId, poNo, payId, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const p = findPo(j, poNo);
      if (!p) return { error: 'That job order no longer exists.' };
      const x = (p.paid || []).find(y => y.id === payId);
      if (!x) return { error: 'That payment is no longer there.' };
      p.paid = p.paid.filter(y => y.id !== payId);
      const c = getContractor(p.contractorId);
      j.log.push(`${fmtMoney(x.amount)} paid to ${c ? c.name : 'contractor'} on ` +
        `${p.no} removed by ${byOwner} — it is owed again`);
      saveJobRecord(j);
      return { job: j, left: poLeft(j, p) };
    },

    /* What this order is owed in the first place — the section cost,
       or whatever the stand-down settled it at on a cancelled job. */
    poOwedOn(jobId, poNo) {
      const j = getJob(jobId);
      const p = j && findPo(j, poNo);
      return p ? poOwed(j, p) : 0;
    },
    poPaidTotal(jobId, poNo) {
      const j = getJob(jobId);
      const p = j && findPo(j, poNo);
      return p ? poPaid(j, p) : 0;
    },
    poLeftToPay(jobId, poNo) {
      const j = getJob(jobId);
      const p = j && findPo(j, poNo);
      return p ? poLeft(j, p) : 0;
    },
    poPayments(jobId, poNo) {
      const j = getJob(jobId);
      const p = j && findPo(j, poNo);
      return p ? (p.paid || []).slice().sort((a, b) =>
        String(a.on).localeCompare(String(b.on))) : [];
    },

    /* Everything paid out to contractors, all time. The counterpart to
       what customers have paid in. */
    paidOutTotal: () => jobs.reduce((t, j) =>
      t + (j.pos || []).reduce((s, p) => s + poPaid(j, p), 0), 0),

    isInstalmentPaid: (jobId, key) => isInstalmentPaid(getJob(jobId), key),
    portalUrl,
    getPortal: jobId => { const j = getJob(jobId); if (!j) return null; const p = ensurePortal(j); saveJobRecord(j); return p; },

    /* Reset the code when a customer says they never got it, or when
       the page has locked itself after too many wrong guesses. */
    resetPortalCode(jobId, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const p = ensurePortal(j);
      p.code = randomCode();
      p.codeSetAt = new Date().toISOString();
      p.tries = 0;
      j.log.push(`Portal code reset by ${byOwner}`);
      saveJobRecord(j);
      return { portal: p };
    },

    /* Voiding never deletes. The document keeps its number, gets a
       VOIDED stamp drawn into its own frozen HTML, and says who did it
       and why — a document that vanishes is worse than a wrong one. */
    voidDocument(id, reason, byOwner) {
      const d = getDocument(id);
      if (!d) return { error: 'That document no longer exists.' };
      if (d.status === 'voided') return { error: 'That one is already voided.' };
      d.status = 'voided';
      d.voidedAt = new Date().toISOString();
      d.voidedBy = byOwner;
      d.voidReason = String(reason || '').trim();
      d.html = d.html.replace('class="fo-doc"', 'class="fo-doc fo-void"');
      saveDocument(d);
      const j = getJob(d.jobId);
      if (j) {
        j.log.push(`${d.no} voided by ${byOwner}${d.voidReason ? ': ' + d.voidReason : ''}`);
        saveJobRecord(j);
      }
      return { document: d };
    },

    /* Void and issue a fresh one in a single move, which is what you
       actually want when you spot a mistake. */
    reissueDocument(id, reason, byOwner) {
      const old = getDocument(id);
      if (!old) return { error: 'That document no longer exists.' };
      const v = this.voidDocument(id, reason, byOwner);
      if (v.error) return v;
      return issueDocument(old.jobId, old.type, byOwner,
        { replaces: old.no, instalment: old.instalment });
    },

    /* ---- money in --------------------------------------------------
       Recorded by hand: you read your bank and tick it here. Issuing
       the receipt is part of the same action, because a payment with
       no receipt is the thing you get asked about later. */
    recordPayment(jobId, { amount, on, method, instalment }, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const amt = Number(amount);
      if (!(amt > 0)) return { error: 'Enter the amount that landed.' };
      if (!(business.bank.accountName && business.bank.accountNumber)) {
        return { error: 'Add the bank account under Settings first, so the receipt can show it.' };
      }
      if (!Array.isArray(j.payments)) j.payments = [];
      const plan = paymentPlan(j);
      const key = instalment || (plan.schedule.find(s => !isInstalmentPaid(j, s.key)) || {}).key || 'full';
      const label = (plan.schedule.find(s => s.key === key) || {}).what || 'Payment';
      const pay = { id: rid(), amount: amt, on: on || isoDate(new Date()),
        method: method || 'Bank transfer', instalment: key, by: byOwner };
      j.payments.push(pay);
      j.log.push(`${fmtMoney(amt)} received (${label.toLowerCase()}) recorded by ${byOwner}`);

      // Money in moves the job on. Stage 5 means "paid for", so any job the
      // first instalment now covers belongs there, however it got to stage 3.
      const first = plan.schedule[0];
      if (j.stage >= 3 && j.stage < 5 && first && isInstalmentPaid(j, first.key)) j.stage = 5;
      saveJobRecord(j);

      const res = issueDocument(jobId, 'receipt', byOwner, {
        received: amt, receivedOn: pay.on, method: pay.method, forWhat: label
      });
      raiseAlert(j, 'pay', `${fmtMoney(amt)} received from ${j.cust.name} for ${j.id}`);
      return { payment: pay, receipt: res.document || null, error: res.error };
    },

    deletePayment(jobId, payId, byOwner) {
      const j = getJob(jobId);
      if (!j || !Array.isArray(j.payments)) return null;
      const p = j.payments.find(x => x.id === payId);
      j.payments = j.payments.filter(x => x.id !== payId);
      if (p) j.log.push(`Payment of ${fmtMoney(p.amount)} removed by ${byOwner} — the receipt stays and should be voided`);
      saveJobRecord(j);
      return j;
    },

    /* ---- the business details that go on every document ---------- */
    getBusiness: effectiveBusiness,
    saveBusinessDetails(fields, byOwner) {
      business = Object.assign({}, business, fields,
        { bank: Object.assign({}, business.bank, fields.bank || {}) });
      business.gstRate = Number(business.gstRate) || 0.15;
      saveBusiness();
      return { business: effectiveBusiness(), by: byOwner };
    },
    bankReady: () => !!(business.bank.accountName && business.bank.accountNumber),

    /* What the bank actually says, typed in from a statement. The
       panel cannot see the account, so the only way to know it has
       drifted is for someone to tell it the real number once in a
       while — and a drift you can see is a drift you can chase. */
    setBankActual(amount, onISO, byOwner) {
      const n = Number(amount);
      if (!isFinite(n)) return { error: 'Enter what the bank says.' };
      const date = String(onISO || '').trim();
      business.bankActual = { amount: Math.round(n * 100) / 100,
        on: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : isoDate(today()),
        by: byOwner };
      saveBusiness();
      return { bankActual: business.bankActual };
    },
    clearBankActual() { delete business.bankActual; saveBusiness(); return { ok: true }; },

    /* ---- separate bank accounts -----------------------------------
       The panel tracks money in and out of the business as a whole.
       With several accounts, customers pay into the first (Main) and
       contractors and expenses go out of it, so every other account
       only changes through transfers recorded here. That makes each
       account's expected balance knowable: the others are their
       transfers, and Main is the business total less the others —
       the same way the accounts workbook works it out. */
    DEFAULT_ACCOUNTS,
    listAccounts: () => (business.accounts || []).slice(),
    setUpAccounts(byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can change the accounts.' };
      if ((business.accounts || []).length) return { error: 'Accounts are already set up.' };
      business.accounts = DEFAULT_ACCOUNTS.map(a => Object.assign({}, a));
      saveBusiness();
      return { accounts: business.accounts };
    },
    renameAccount(id, name, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can change the accounts.' };
      const a = (business.accounts || []).find(x => x.id === id);
      const n = String(name || '').trim().slice(0, 40);
      if (!a || !n) return { error: 'Give it a name.' };
      a.name = n; saveBusiness();
      return { account: a };
    },

    /* What each account should hold, from transfers alone (plus Main
       taking the rest), next to what the bank last said. */
    accountsPosition() {
      const accts = business.accounts || [];
      if (!accts.length) return null;
      const total = this.expectedBalance().expected;
      const net = Object.fromEntries(accts.map(a => [a.id, 0]));
      movements.filter(m => m.kind === 'transfer').forEach(m => {
        if (m.from in net) net[m.from] -= m.amount;
        if (m.to in net) net[m.to] += m.amount;
      });
      const mainId = accts[0].id;
      const others = accts.slice(1).reduce((t, a) => t + net[a.id], 0);
      const bal = business.accountBalances || {};
      const rows = accts.map(a => {
        const expected = Math.round((a.id === mainId ? total - others : net[a.id]) * 100) / 100;
        const actual = bal[a.id] || null;
        return { id: a.id, name: a.name, expected, actual,
          diff: actual ? Math.round((actual.amount - expected) * 100) / 100 : null };
      });
      return { rows, total };
    },

    /* What the bank says, account by account. The single total the
       rest of the panel (and the morning accounts sync) compares
       against is kept as the sum, so nothing that reads it changes. */
    setAccountBalances(amounts, onISO, byOwner) {
      const accts = business.accounts || [];
      if (!accts.length) return { error: 'Set up your bank accounts first.' };
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(onISO || '')) ? onISO : isoDate(today());
      const next = Object.assign({}, business.accountBalances || {});
      for (const a of accts) {
        const raw = amounts[a.id];
        if (raw === '' || raw == null) continue;
        const n = Number(raw);
        if (!isFinite(n)) return { error: 'Check the figure for ' + a.name + '.' };
        next[a.id] = { amount: Math.round(n * 100) / 100, on: date, by: byOwner };
      }
      const missing = accts.filter(a => !next[a.id]).map(a => a.name);
      if (missing.length) return { error: 'Add a figure for ' + missing.join(', ') + ' (0 is fine).' };
      business.accountBalances = next;
      const sum = accts.reduce((t, a) => t + next[a.id].amount, 0);
      business.bankActual = { amount: Math.round(sum * 100) / 100, on: date, by: byOwner };
      saveBusiness();
      return { bankActual: business.bankActual, balances: next };
    },

    /* ---- the customer accepting a quote ---------------------------
       Called from the panel when they ring, and by the public function
       when they tap the button. Either way it is recorded against the
       quote number and the terms version they were shown. */
    getAcceptance,
    portalGate,
    /* `by` is who said yes, where a person can be named: the manager
       who approved it in the portal, or the person on the phone when
       you take it verbally. Without a name an acceptance is only ever
       "someone agreed", which is no use when it is queried. */
    recordAcceptance(jobId, how, at, by) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      if (getAcceptance(jobId)) return { job: j, already: true };
      const q = latestDoc(jobId, 'quote');
      const a = { jobId, at: at || new Date().toISOString(), how: how || 'online',
        quoteNo: q ? q.no : null, termsVersion: business.termsVersion };
      if (by && String(by.name || '').trim()) {
        a.byName = String(by.name).trim().slice(0, 120);
        if (by.title) a.byTitle = String(by.title).trim().slice(0, 120);
        if (by.clientId) a.byClientId = String(by.clientId);
      }
      acceptances.push(a);
      saveAcceptance(a);
      if (j.stage < 3) j.stage = 3;
      j.log.push(`Quote ${q ? q.no + ' ' : ''}accepted by ${a.byName || 'the customer'} (${acceptHow(a)}), terms v${a.termsVersion}`);
      saveJobRecord(j);
      raiseAlert(j, 'accept', `${j.cust.name} accepted ${q ? q.no : 'the quote'} for ${j.id}`);
      return { job: j, acceptance: a };
    },

    /* The customer accepted on their own page; the panel notices on its
       next refresh and moves the job along. The acceptance itself is
       already recorded — this only catches the job up. */
    applyPendingAcceptances(byOwner) {
      const moved = [];
      acceptances.forEach(a => {
        const j = getJob(a.jobId);
        if (!j || j.stage >= 3 || j.status !== 'active') return;
        j.stage = 3;
        j.log.push(`Quote ${a.quoteNo || ''} accepted by ${a.byName || 'the customer'}`
          + ` ${acceptHow(a)}, terms v${a.termsVersion}`);
        saveJobRecord(j);
        raiseAlert(j, 'accept', `${a.byName || j.cust.name} accepted ${a.quoteNo || 'the quote'} for ${j.id}`);
        moved.push(j.id);
      });
      return moved;
    },

    /* ---- prices ---------------------------------------------------
       lineItem is how the UI should look up a priced line: it returns
       the job's own frozen copy once one exists, and the live rate card
       before that. Reading the rate card directly would make a finished
       job's figures change whenever a contractor puts their prices up. */
    lineItem,

    /* Deliberate re-pricing: the contractor's price genuinely changed
       before the customer accepted, so take a fresh copy. */
    repriceJob(id, byOwner) {
      const j = getJob(id);
      if (!j) return null;
      const before = jobCost(j);
      freezeJob(j);
      const after = jobCost(j);
      j.log.push(`Re-priced at today's rates by ${byOwner}: ${fmtMoney(customerPrice(before, j))} → ${fmtMoney(customerPrice(after, j))}`);
      saveJobRecord(j);
      return { job: j, before: customerPrice(before, j), after: customerPrice(after, j) };
    },

    /* ---- standby ------------------------------------------------- */
    listStandby: () => jobs.filter(j => j.status === 'standby'),

    /* Standby jobs that have reached their move-out date. These are the
       only ones that need you: either they rang and it is live, or the
       flat is gone and it is cancelled. */
    standbyDue() {
      const today = isoDate(startOfDay(new Date()));
      return jobs.filter(j => j.status === 'standby' && j.cust.moveDate && j.cust.moveDate <= today)
        .sort((a, b) => String(a.cust.moveDate).localeCompare(String(b.cust.moveDate)));
    },

    /* They rang after all. Back to the stage it was at, with a new date,
       because by now the old one is almost certainly past. */
    retrieveJob(id, newDate, byOwner) {
      const j = getJob(id);
      if (!j) return { error: 'That job no longer exists.' };
      if (!newDate) return { error: 'Set the new date first.' };
      const was = j.cust.moveDate;
      j.status = 'active';
      j.statusReason = '';
      j.cust.moveDate = newDate;
      j.log.push(`Taken off standby by ${byOwner}, job date ${was || 'unset'} → ${newDate}`);
      saveJobRecord(j);
      return { job: j };
    },

    /* ---- notes you type yourself, alongside the automatic log ---- */
    addNote(id, text, byOwner) {
      const j = getJob(id);
      if (!j || !text.trim()) return null;
      const note = { at: new Date().toISOString(), by: byOwner, text: text.trim() };
      j.notes.unshift(note);
      saveJobRecord(j);
      return note;
    },
    deleteNote(id, at) {
      const j = getJob(id);
      if (!j) return;
      j.notes = j.notes.filter(n => n.at !== at);
      saveJobRecord(j);
    },

    /* ---- has this come in before? -------------------------------
       Pasting the same row twice is easy to do. Matches on the quote
       reference first, then the phone or email, then the address. */
    findPossibleDuplicate({ ref, phone, email, address, moveDate }) {
      const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9@.]/g, '');
      const r = norm(ref), p = phoneKey(phone), e = emailKey(email), a = norm(address);
      return jobs.find(j => {
        if (r && r !== '—' && norm(j.cust.ref) === r) return true;
        if (p && phoneKey(j.cust.phone) === p && j.cust.moveDate === moveDate) return true;
        if (e && emailKey(j.cust.email) === e && j.cust.moveDate === moveDate) return true;
        if (a && a.length > 8 && norm(j.cust.address) === a && j.cust.moveDate === moveDate) return true;
        return false;
      }) || null;
    },

    deleteJob(id) {
      /* Mark the paperwork before the job goes, so nothing is left
         pointing at a job that no longer exists without saying so. */
      const when = new Date().toISOString();
      documents.filter(d => d.jobId === id && !d.orphanedFrom).forEach(d => {
        d.orphanedFrom = id;
        d.orphanedAt = when;
        queueSave('document', d.id, d);
      });
      /* The nudges on Home are not records — they are things to do on a
         job that is gone. */
      alerts = alerts.filter(a => {
        if (a.jobId !== id) return true;
        removeRecord('alert', a.id);
        return false;
      });
      jobs = jobs.filter(j => j.id !== id);
      removeRecord('job', id);
    },

    /* The documents left behind by deleted jobs, for the day someone
       needs to find one. Nothing in the panel shows these on a job. */
    orphanedDocuments: () => documents.filter(d => d.orphanedFrom)
      .map(d => ({ id: d.id, no: d.no, type: d.type, status: d.status,
        total: d.total, issuedAt: d.issuedAt, from: d.orphanedFrom })),

    /* Only for clearing out paperwork from a mock job. */
    purgeOrphanedDocuments(fromJobId) {
      const hit = documents.filter(d => d.orphanedFrom &&
        (!fromJobId || d.orphanedFrom === fromJobId));
      hit.forEach(d => removeRecord('document', d.id));
      documents = documents.filter(d => !hit.includes(d));
      return hit.map(d => d.no);
    },

    setJobOwner(id, newOwner, byOwner) {
      const j = getJob(id);
      if (!j || j.owner === newOwner) return j;
      j.owner = newOwner;
      j.log.push(`Owner changed to ${newOwner} by ${byOwner}`);
      saveJobRecord(j);
      return j;
    },

    logActivity(id, text) {
      const j = getJob(id);
      if (!j) return;
      j.log.push(text);
      saveJobRecord(j);
    },

    /* Saves edits made to a job's sections (items, access, notes,
       photos) from anywhere in the UI. */
    touchJob(id) {
      const j = getJob(id);
      if (j) saveJobRecord(j);
      return j;
    },

    /* Sending the estimate still locks the rates — that is the point of
       it — but it no longer moves the stage, because the job has not
       advanced just because someone asked for the itemised version. */
    /* "I've sent the estimate" is the one action at Scoped, so it has
       to move the job. Issuing an estimate DOCUMENT deliberately moves
       nothing — it is a courtesy copy most customers never ask for —
       but telling the panel you have sent the customer their price is
       the step itself, and for a while this logged that and left the
       job sitting at Scoped with nothing else to press. */
    sendEstimate(id, byOwner) {
      const j = getJob(id);
      freezeJob(j);
      if (j.stage < 2) j.stage = 2;
      j.log.push(`Estimate sent to the customer by ${byOwner} — prices locked at today's rates`);
      saveJobRecord(j);
      return j;
    },

    /* Sending the formal quote does not move the stage on its own —
       the job is already at Accepted and the next real event is the
       invoice. But something has to change, or the button looks
       broken and gets pressed again. The date is what changes, and
       the stage card reads it to offer the next step instead of the
       same one. */
    markQuoteSent(id, byOwner) {
      const j = getJob(id);
      freezeJob(j);
      if (j.stage < 2) j.stage = 2;
      j.quoteSentAt = new Date().toISOString();
      j.log.push(`Quote sent by ${byOwner} — prices locked at today's rates`);
      saveJobRecord(j);
      return j;
    },

    markAccepted(id) {
      const j = getJob(id);
      j.stage = 3;
      j.log.push('Customer accepted the quote');
      raiseAlert(j, 'accept', `${j.cust.name} accepted the quote for ${j.id}`);
      saveJobRecord(j);
      return j;
    },

    markInvoiced(id, byOwner) {
      const j = getJob(id);
      if (j.stage < 4) j.stage = 4;
      j.log.push(`Invoice sent by ${byOwner}`);
      saveJobRecord(j);
      return j;
    },

    /* Payment and issuing the job orders are separate now: the money
       landing doesn't mean you're ready to send contractors out. */
    /* markPaymentReceived used to live here. It set the stage to 5 and
       logged that the money had come in, but wrote no payment and
       raised no receipt — so the job claimed the deposit was banked
       while the Money page correctly showed the full amount still
       owed, and the pipeline went on to job orders on money the
       business did not have. recordPayment above does the real thing,
       moves the stage itself, and issues the receipt with it. */

    /* Public liability cover on everyone about to be sent to this job,
       as it stands today.

       It does not block anything. Dan's call was to warn loudly and
       still let the order go, because a job that has to happen on
       Saturday happens on Saturday — but the warning has to be there,
       and what was known at the time has to be written down. */
    coverCheck(jobId) {
      const j = getJob(jobId);
      if (!j) return { ok: true, problems: [] };
      const seen = new Set(), problems = [];
      for (const s of Object.values(j.sections || {})) {
        const c = s && s.contractorId ? getContractor(s.contractorId) : null;
        if (!c || seen.has(c.id)) continue;
        seen.add(c.id);
        const bad = coverProblem(c);
        if (bad) problems.push(bad);
      }
      return { ok: problems.length === 0, problems };
    },

    createPurchaseOrders(jobId) {
      const j = getJob(jobId);
      const made = [];
      for (const [k, s] of Object.entries(j.sections)) {
        const c = s.contractorId ? getContractor(s.contractorId) : null;
        const bad = coverProblem(c);
        made.push(Object.assign({
          no: nextPoNoFor(j, made), key: k, contractorId: s.contractorId,
          status: 'awaiting', issued: isoDate(new Date()),
          due: isoDate(addBusinessDays(new Date(), 2)), photos: 0
        }, /* What was true about their cover when this went out. Kept on
              the order itself, because a certificate renewed next week
              would otherwise erase the fact that it was not in place on
              the day. */
        bad ? { coverWas: bad.state, coverExpiry: bad.expiry || '' } : {}));
      }
      j.pos = made;
      j.stage = 6;
      j.log.push(`Job orders issued: ${made.map(p => p.no + ' to ' + (getContractor(p.contractorId)?.name || '?')).join(', ')}`);
      const sentBad = made.filter(p => p.coverWas);
      if (sentBad.length) {
        j.log.push('Sent without current public liability cover: '
          + sentBad.map(p => (getContractor(p.contractorId)?.name || '?')
            + ' (' + (p.coverWas === 'none' ? 'no certificate on file'
              : 'expired ' + fmtDate(p.coverExpiry)) + ')').join(', '));
      }
      saveJobRecord(j);
      return j.pos;
    },

    setPoStatus(jobId, poNo, status, extra = {}) {
      const j = getJob(jobId), p = findPo(j, poNo);
      if (!p) return null;
      const c = getContractor(p.contractorId);
      Object.assign(p, { status }, extra);
      const name = c?.name || 'Contractor';
      if (status === 'accepted') {
        j.log.push(`${name} accepted ${p.no}`);
        raiseAlert(j, 'caccept', `${name} accepted ${p.no} for ${j.cust.name}`);
      } else if (status === 'declined') {
        j.log.push(`${name} declined ${p.no}: ${p.reason}`);
        raiseAlert(j, 'decline', `${name} declined ${p.no} for ${j.cust.name}: ${p.reason}`);
      } else if (status === 'silent') {
        if (c) { c.strikes++; saveContractor(c); }
        j.log.push(`${name} did not reply to ${p.no} within 2 business days (strike ${c?.strikes} of 3)`);
        raiseAlert(j, 'silent', `${name} hasn't replied to ${p.no} for ${j.cust.name}. Strike ${c?.strikes} of 3.`);
        if (c && c.strikes >= 3) j.log.push(`${name} now has 3 strikes. Decide whether to keep sending them work.`);
      } else if (status === 'done') {
        j.log.push(`${name} marked ${p.no} done with ${p.photos} photo${p.photos === 1 ? '' : 's'}`);
        raiseAlert(j, 'done', `${name} marked ${p.no} done for ${j.cust.name}`);
      }
      saveJobRecord(j);
      return p;
    },

    replacePurchaseOrder(jobId, poNo, newContractorId) {
      const j = getJob(jobId), old = findPo(j, poNo);
      const s = j.sections[old.key];
      const from = getContractor(s.contractorId), to = getContractor(newContractorId);
      const lines = {};
      Object.entries(s.lines).forEach(([iid, q]) => {
        const name = getRateItem(s.contractorId, iid)?.name;
        const match = to.items.find(i => i.section === old.key && i.name === name);
        if (match) lines[match.id] = q;
      });
      s.contractorId = newContractorId;
      s.lines = lines;
      // The new contractor's items are new ids, so they need their own
      // frozen rates; the old ones are no longer referenced.
      if (j.pricedAt) freezeJob(j, true);
      if (old.status === 'silent') old.wasSilent = true;
      old.status = 'replaced';
      const fresh = { no: nextPoNoFor(j), key: old.key, contractorId: newContractorId,
        status: 'awaiting', issued: isoDate(new Date()),
        due: isoDate(addBusinessDays(new Date(), 2)), photos: 0 };
      j.pos.push(fresh);
      const matched = Object.keys(lines).length;
      j.log.push(`${fresh.no} issued to ${to.name} to replace ${old.no} (${from?.name || '?'}). ` +
        (matched ? 'Items were matched by name, so check the price.' : 'None of the items matched, so re-price this section.'));
      saveJobRecord(j);
      return { po: fresh, matched };
    },

    /* Same contractor, corrected order. You could only replace an order
       with a different contractor before, so a wrong quantity or a
       changed date left the contractor holding a sheet you couldn't
       correct. The old number is superseded rather than edited, so
       there is never a question about which sheet is the live one. */
    reissuePurchaseOrder(jobId, poNo, what, byOwner) {
      const j = getJob(jobId), old = findPo(j, poNo);
      if (!old) return { error: 'That job order no longer exists.' };
      if (old.status === 'replaced') return { error: 'That order has already been superseded.' };
      if (old.status === 'done') return { error: 'That one is already marked done.' };
      const c = getContractor(old.contractorId);
      if (old.status === 'silent') old.wasSilent = true;
      old.status = 'replaced';
      old.reason = '';          // not their fault, so no strike and no decline
      const fresh = { no: nextPoNoFor(j), key: old.key, contractorId: old.contractorId,
        status: 'awaiting', issued: isoDate(new Date()),
        due: isoDate(addBusinessDays(new Date(), 2)), photos: 0,
        corrects: old.no };
      j.pos.push(fresh);
      j.log.push(`${fresh.no} re-issued to ${c?.name || 'contractor'}, correcting ${old.no}` +
        (what ? `: ${what}` : '') + `, by ${byOwner}`);
      saveJobRecord(j);
      return { po: fresh, replaced: old.no, contractor: c?.name || 'the contractor' };
    },

    /* Signing a job off is where it leaves your pipeline, so it is the
       last moment anyone looks at it. Letting that happen with money
       still owing is how a balance quietly never gets chased.
       Overridable - sometimes you have agreed something - but it has
       to be a decision rather than an oversight, and it is logged. */
    signOffJob(id, byOwner, anyway) {
      const j = getJob(id);
      if (!j) return { error: 'That job no longer exists.' };
      const owing = owingOn(j);
      if (owing > 0 && !anyway) {
        return { blocked: true, owing, why: fmtMoney(owing) + ' is still owing on this job.' };
      }
      j.stage = 7;
      j.log.push(owing > 0
        ? 'Signed off by ' + byOwner + ' with ' + fmtMoney(owing) + ' still owing'
        : 'Completion check signed off by ' + byOwner);
      saveJobRecord(j);
      return { job: j, owing };
    },

    /* ---------- aftercare -------------------------------------------
       The two things that happen after a job is signed off and that
       nobody writes down.

       The review ask, because a review you meant to ask for is worth
       nothing, and because asking the same person twice is worse than
       not asking at all — a flat of five who each get two messages
       remembers that, not the clean.

       The bond outcome, because it is the only honest measure of
       whether an end-of-tenancy clean worked. A contractor whose
       flats keep losing bond is a contractor with a problem, and
       without this nobody would ever notice. It also decides whether
       asking for a review is a good idea this week. */
    BOND_OUTCOMES: {
      returned: { label: 'They got the whole bond back', good: true },
      partial:  { label: 'Part of it was withheld', amount: true },
      withheld: { label: 'The bond was withheld', amount: true },
      na:       { label: 'No bond in play' },
      unknown:  { label: "They haven't heard yet", open: true }
    },

    REVIEW_RESULTS: {
      left:     { label: 'They left one' },
      declined: { label: 'They said no' },
      silent:   { label: 'No answer' }
    },

    /* Everything the sign-off screen needs to know, in one call: what
       has been recorded on this job, and whether this customer has
       already been asked on another one. */
    aftercare(jobId) {
      const j = getJob(jobId);
      if (!j) return null;
      const a = j.aftercare || {};

      /* The same person can be a different job. Matched on the
         customer record first, then on email, because a flat that
         books twice in a year is not always linked up. */
      const key = emailKey(j.cust.email || '');
      const elsewhere = jobs.filter(o => o.id !== j.id
          && ((j.custId && o.custId === j.custId)
            || (key && emailKey(o.cust.email || '') === key))
          && o.aftercare && o.aftercare.askedAt)
        .map(o => ({ jobId: o.id, at: o.aftercare.askedAt,
          result: (o.aftercare.result || ''),
          address: o.cust.address }))
        .sort((x, y) => String(y.at).localeCompare(String(x.at)));

      /* A flat that lost bond is not a flat to ask for a review this
         week. Not a rule, because sometimes it was nothing to do with
         us — but it should have to be a decision. */
      /* Only worth saying before the ask goes out. Afterwards it is
         advice about a decision already made, which is just noise. */
      const sore = !a.askedAt && (a.bond === 'partial' || a.bond === 'withheld');

      return {
        asked: !!a.askedAt, askedAt: a.askedAt || '', askedBy: a.askedBy || '',
        result: a.result || '', resultAt: a.resultAt || '',
        bond: a.bond || '', bondAmount: Number(a.bondAmount || 0),
        bondAt: a.bondAt || '', bondNote: a.bondNote || '',
        signedOff: j.stage >= 7,
        askedBefore: elsewhere,
        /* Said as a caution, never as a block — the panel does not get
           to decide who Dan talks to. */
        caution: elsewhere.length
          ? 'This customer was already asked on ' + elsewhere[0].jobId +
            '. Asking again is how a thank-you turns into spam.'
          : sore ? 'They did not get all of their bond back. Worth sorting that out before you ask them to say something nice.'
          : ''
      };
    },

    recordReviewAsk(jobId, byOwner, undo) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      j.aftercare = j.aftercare || {};
      if (undo) {
        delete j.aftercare.askedAt; delete j.aftercare.askedBy;
        delete j.aftercare.result; delete j.aftercare.resultAt;
        j.log.push('Review ask un-recorded by ' + byOwner);
      } else {
        j.aftercare.askedAt = new Date().toISOString();
        j.aftercare.askedBy = byOwner;
        j.log.push('Review asked for by ' + byOwner);
      }
      saveJobRecord(j);
      return { aftercare: this.aftercare(jobId) };
    },

    recordReviewResult(jobId, result, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      if (result && !this.REVIEW_RESULTS[result]) return { error: 'Not one of the options.' };
      j.aftercare = j.aftercare || {};
      if (!j.aftercare.askedAt && result) {
        return { error: 'Record that you asked them first.' };
      }
      if (result) {
        j.aftercare.result = result;
        j.aftercare.resultAt = new Date().toISOString();
        j.log.push('Review: ' + this.REVIEW_RESULTS[result].label.toLowerCase() +
          ', recorded by ' + byOwner);
      } else {
        delete j.aftercare.result; delete j.aftercare.resultAt;
      }
      saveJobRecord(j);
      return { aftercare: this.aftercare(jobId) };
    },

    recordBond(jobId, fields, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const outcome = String(fields.outcome || '');
      if (!this.BOND_OUTCOMES[outcome]) return { error: 'Say how the bond went.' };
      const needs = !!this.BOND_OUTCOMES[outcome].amount;
      let amount = 0;
      if (needs) {
        amount = Math.round(Number(fields.amount) * 100) / 100;
        if (!(amount > 0)) return { error: 'How much was withheld?' };
        if (amount > 100000) return { error: 'That looks like too much to be a bond.' };
      }
      j.aftercare = j.aftercare || {};
      Object.assign(j.aftercare, { bond: outcome, bondAmount: amount,
        bondAt: new Date().toISOString(), bondBy: byOwner,
        bondNote: String(fields.note || '').trim().slice(0, 300) });
      j.log.push('Bond outcome: ' + this.BOND_OUTCOMES[outcome].label.toLowerCase() +
        (amount ? ' (' + fmtMoney(amount) + ')' : '') + ', recorded by ' + byOwner);
      saveJobRecord(j);
      return { aftercare: this.aftercare(jobId) };
    },

    /* Jobs signed off with aftercare still to do, so it is a list
       rather than something you have to remember a job to find. */
    aftercareDue() {
      return jobs.filter(j => j.status === 'active' && j.stage >= 7)
        .map(j => ({ job: j, care: this.aftercare(j.id) }))
        .filter(x => !x.care.asked || !x.care.bond || x.care.bond === 'unknown')
        .sort((a, b) => String(b.job.cust.moveDate).localeCompare(String(a.job.cust.moveDate)));
    },

    /* How the cleans are actually going, by contractor. The number a
       rate-card conversation should start from. */
    bondRecord(fromISO, toISO) {
      const rows = {};
      jobs.filter(j => j.stage >= 7 && j.aftercare && j.aftercare.bond
          && j.aftercare.bond !== 'na' && j.aftercare.bond !== 'unknown'
          && (!fromISO || (j.cust.moveDate >= fromISO && j.cust.moveDate <= toISO)))
        .forEach(j => {
          const sec = j.sections.cleaning;
          const c = sec && sec.contractorId ? getContractor(sec.contractorId) : null;
          const id = c ? c.id : 'none';
          const row = rows[id] || (rows[id] = { id, name: c ? c.name : 'No cleaner on the job',
            jobs: 0, back: 0, short: 0, withheld: 0 });
          row.jobs++;
          if (j.aftercare.bond === 'returned') row.back++;
          else { row.short++; row.withheld += Number(j.aftercare.bondAmount || 0); }
        });
      return Object.values(rows).sort((a, b) => b.jobs - a.jobs);
    },

    newSection(key) {
      return { contractorId: contractorsCovering(key)[0]?.id || null, lines: {}, access: [], notes: '', photos: [] };
    },

    /* ---------- one-off lines ---------------------------------------
       Something that is not on anybody's rate card: a skip hire, a
       locksmith, a carpet repair, a fixed price you agreed on the
       phone. The figure you type is what the customer pays.

       `sectionKey` decides who does it. Give it one of the four service
       keys and the line joins that section, so it appears on that
       contractor's job order and they are paid for it. Leave it out and
       it goes to the extras section, which has no contractor — nothing
       is ordered and nobody is paid; it is yours or a pass-through.

       Allowed on a job that is already quoted, same as any other added
       item: the line is frozen as it is created, so it cannot move the
       price of anything already sent. */
    /* Writes a one-off straight into a `sections` object. The
       walk-through needs this: it edits a draft that has no job id yet,
       so it cannot go through addOneOff below. Both call the same
       validation, so the walk-through and an existing job refuse the
       same bad input in the same words. */
    addOneOffTo(sections, spec) {
      const v = validateOneOff(spec);
      if (v.error) return v;
      const { key, label, price, n, unit, comm } = v;
      if (!sections[key]) sections[key] = this.newSection(key);
      const sec = sections[key];
      const iid = 'oo-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4);
      sec.frozen = sec.frozen || {};
      sec.frozen[iid] = { id: iid, name: label, unit, type: 'fixed',
        rate: price, section: key, oneoff: true, comm };
      sec.lines[iid] = n;
      return { id: iid, sectionKey: key, label, price, qty: n, comm,
        /* What the customer ends up seeing for this line. */
        shown: comm === null ? price * n : Math.round(price * n * (1 + comm)) };
    },

    addOneOff(jobId, spec, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const r = this.addOneOffTo(j.sections, spec);
      if (r.error) return r;
      /* Frozen as it is created, so it can be added to a job that is
         already quoted without touching the price of anything already
         sent. */
      j.log.push(`One-off added by ${byOwner}: ${r.label}` +
        (r.qty > 1 ? ` ×${r.qty}` : '') + ` at ${fmtMoney(r.price * r.qty)}` +
        (r.sectionKey === EXTRAS_KEY ? ' (no contractor)' : ` on ${sectionLabel(r.sectionKey)}`));
      saveJobRecord(j);
      return Object.assign({ job: j }, r);
    },

    /* Remove from a draft's sections — the walk-through counterpart to
       removeOneOff. */
    removeOneOffFrom(sections, iid) {
      for (const [k, sec] of Object.entries(sections)) {
        const f = sec.frozen && sec.frozen[iid];
        if (!f || !isOneOff(f)) continue;
        delete sec.lines[iid];
        delete sec.frozen[iid];
        if (k === EXTRAS_KEY && !Object.keys(sec.lines).length) delete sections[k];
        return { name: f.name, amount: f.rate };
      }
      return { error: 'That one-off is no longer on this job.' };
    },

    /* Removing a one-off takes the frozen entry with it. Nothing else
       references it, so leaving it behind would just be litter. */
    removeOneOff(jobId, iid, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      /* Once a quote is out the customer is holding this number, so a
         line cannot just disappear from under it. Re-pricing is the
         deliberate way to change what was sent. */
      if (j.pricedAt && j.stage >= 2) {
        return { error: 'This job is quoted. Re-price it if a line needs to come off.' };
      }
      const qty = Object.values(j.sections)
        .reduce((n, s) => n || (isOneOff(s.frozen && s.frozen[iid]) ? s.lines[iid] : 0), 0);
      const r = this.removeOneOffFrom(j.sections, iid);
      if (r.error) return r;
      j.log.push(`One-off removed by ${byOwner}: ${r.name} (${fmtMoney(r.amount * (qty || 1))})`);
      saveJobRecord(j);
      return { job: j };
    },

    /* ---------- the site visit --------------------------------------
       cust.visit is the booking; this is what happened when you got
       there. Kept on the job rather than the walk-through draft so it
       survives whatever the walk-through turns into — including a visit
       where you never got through the door and there is no scope at
       all. */
    newVisit, jobVisit, visitPeople,

    /* Stamps when you arrived. Only the first one counts: pressing it
       again on a second walk round the flat must not quietly rewrite
       what time you turned up, which is the whole evidential point of
       it when a customer says nobody came. */
    arriveAtVisit(jobId, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      j.visit = Object.assign(newVisit(), j.visit || {});
      if (j.visit.arrivedAt) return { job: j, already: true, at: j.visit.arrivedAt };
      j.visit.arrivedAt = new Date().toISOString();
      j.log.push(`${byOwner} arrived on site at ` +
        new Date(j.visit.arrivedAt).toLocaleTimeString('en-NZ',
          { hour: 'numeric', minute: '2-digit' }));
      saveJobRecord(j);
      return { job: j, at: j.visit.arrivedAt };
    },

    /* Who showed you round, who is actually authorising the work, and
       where the keys are. Saved as one patch because they are filled in
       together, standing in the hallway. */
    saveVisitDetails(jobId, patch, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const was = jobVisit(j);
      const v = Object.assign(newVisit(), j.visit || {});

      if (patch.requesterOnSite !== undefined) v.requesterOnSite = !!patch.requesterOnSite;
      if (patch.present !== undefined) v.present = String(patch.present).trim().slice(0, 200);
      if (patch.authoriser) {
        v.authoriser = {
          name: String(patch.authoriser.name || '').trim().slice(0, 80),
          role: String(patch.authoriser.role || '').trim().slice(0, 40),
          phone: String(patch.authoriser.phone || '').trim().slice(0, 40)
        };
      }
      if (patch.keys) {
        v.keys = {
          holder: String(patch.keys.holder || '').trim().slice(0, 40),
          code: String(patch.keys.code || '').trim().slice(0, 40),
          notes: String(patch.keys.notes || '').trim().slice(0, 200)
        };
      }
      j.visit = v;

      /* When it was the person who asked for the job, their role is
         worth keeping on their record — a property manager is the same
         thing on every job they send, so this is what stops you typing
         it out again next time. */
      let remembered = null;
      if (v.requesterOnSite && v.authoriser.role && j.custId) {
        const c = getCustomer(j.custId);
        if (c && c.role !== v.authoriser.role) {
          c.role = v.authoriser.role;
          saveCustomer(c);
          remembered = c.name;
        }
      }

      /* One line in the history, not four. The useful fact is that the
         authoriser changed, because that is the person a dispute turns
         on — not that a phone number was tidied up. */
      const people = visitPeople(j);
      if (!was.requesterOnSite && v.requesterOnSite) {
        j.log.push(`${byOwner} recorded that ${people.authoriser.name || 'the person who asked for the job'} was on site`);
      } else if (was.authoriser.name !== v.authoriser.name && v.authoriser.name) {
        j.log.push(`${byOwner} recorded ${v.authoriser.name}` +
          (v.authoriser.role ? ` (${v.authoriser.role})` : '') + ' as authorising the work');
      } else if (JSON.stringify(was) !== JSON.stringify(jobVisit(j))) {
        j.log.push(`Visit details updated by ${byOwner}`);
      }
      saveJobRecord(j);
      return { job: j, remembered };
    },

    /* How the visit ended. "Couldn't get in" and "needs another visit"
       both leave the job exactly where it was — nothing is priced, so
       nothing should move — and both surface on Home until they are
       cleared, which is the point: a wasted trip that nobody sees is a
       job that quietly dies. */
    setVisitOutcome(jobId, outcome, detail, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      if (!VISIT_OUTCOMES[outcome]) return { error: 'Pick what happened with the visit.' };

      const v = Object.assign(newVisit(), j.visit || {});
      if (outcome === 'noaccess') {
        const why = String(detail || '').trim();
        if (!why) return { error: 'Say why you couldn’t get in — future-you will want to know.' };
        v.reason = why.slice(0, 200);
        v.outstanding = [];
      } else if (outcome === 'revisit') {
        const list = (Array.isArray(detail) ? detail : String(detail || '').split('\n'))
          .map(s => String(s).trim()).filter(Boolean).slice(0, 12);
        if (!list.length) return { error: 'List what still needs doing on the next visit.' };
        v.outstanding = list;
        v.reason = '';
      } else {
        v.reason = ''; v.outstanding = [];
      }
      v.outcome = outcome;
      j.visit = v;

      j.log.push(`Visit marked "${VISIT_OUTCOMES[outcome]}" by ${byOwner}` +
        (outcome === 'noaccess' ? `: ${v.reason}` : '') +
        (outcome === 'revisit' ? `: ${v.outstanding.length} thing${v.outstanding.length === 1 ? '' : 's'} outstanding` : ''));
      saveJobRecord(j);
      return { job: j, outcome };
    },

    /* The move-out date moving while you are standing in the flat is
       routine — they got their dates wrong, or the tenancy shifted.
       Changing it does not touch the price, so it is allowed at any
       stage, but once job orders are out the contractors are holding
       the old date and have to be told. */
    setMoveDate(jobId, date, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };
      const d = String(date || '').trim();
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { error: 'That date did not read properly.' };
      const was = j.cust.moveDate || '';
      if (was === d) return { job: j, unchanged: true };

      j.cust.moveDate = d;
      j.log.push(`Move-out date changed from ${was ? fmtDate(was) : 'not set'} to ` +
        `${d ? fmtDate(d) : 'not set'} by ${byOwner}`);

      /* Anyone already holding a job order has the old date in writing.
         Saying so here is cheaper than finding out on the day. */
      const told = livePos(j).filter(p => p.status === 'accepted' || p.status === 'awaiting');
      if (told.length) {
        j.log.push(`${told.length} contractor${told.length === 1 ? ' has' : 's have'} the old date on a job order — tell them`);
      }
      saveJobRecord(j);
      return { job: j, warnContractors: told.map(p => ({
        no: p.no, name: getContractor(p.contractorId)?.name || 'Contractor' })) };
    },

    /* ---- photos --------------------------------------------------
       Downscaled in the browser before upload, then stored as a blob
       and referenced by key. A raw phone photo is several megabytes and
       would be refused; this keeps uploads quick on a patchy site
       connection too. */
    async uploadPhoto(file) {
      const dataUrl = await shrink(file);
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'photo', dataUrl })
      });
      const body = await res.json();
      if (!res.ok || body.error) throw new Error(body.error || 'Upload failed');
      return body.key;
    },
    photoUrl: key => `${API}?action=photo&key=${encodeURIComponent(key)}`,

    /* ---- money --------------------------------------------------- */
    sectionCost, jobCost, customerPrice, paymentTerms, gstWithin, exGst,
    isOneOff, oneOffLines, jobFixedTotal, oneOffComm, isFixedLine, oneOffTotals,
    /* ---------- the contractor's own link ---------------------------
       A cleaner is not going to keep a password. They will not reset
       one either, and the first time they are asked to is the last
       time they update their rates. So the link IS the credential, the
       same way a customer's job page is.

       Which means two things have to be true. It must be long enough
       that it cannot be guessed, and it must be revocable in one
       click, because a link that cannot be withdrawn is a key you can
       never take back off a contractor you have stopped using.

       Only the hash is kept. Issuing a new link replaces it, which is
       what revoking means here: the old URL stops working the moment
       the new one exists. */
    async issueContractorLink(cid, byOwner) {
      if (!can(byOwner, 'rates')) return { error: 'Partners only.' };
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'contractorLink', id: cid })
      });
      if (signedOut(res)) return { error: 'Signed out.' };
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.url) {
        return { error: out.error || 'Could not make a link.' };
      }
      /* The record carries only that a link exists and when, so the
         panel can show "issued 3 December" without holding the token.
         The server keeps the hash. */
      c.link = { issuedAt: out.issuedAt, by: byOwner };
      saveContractor(c);
      /* The URL is returned once, here, and never stored. If Dan loses
         it he issues another, which is the same action as revoking. */
      return { url: out.url, issuedAt: out.issuedAt };
    },

    async revokeContractorLink(cid, byOwner) {
      if (!can(byOwner, 'rates')) return { error: 'Partners only.' };
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'contractorLink', id: cid, revoke: true })
      });
      if (signedOut(res)) return { error: 'Signed out.' };
      const out = await res.json().catch(() => ({}));
      if (!res.ok) return { error: out.error || 'Could not revoke it.' };
      delete c.link;
      saveContractor(c);
      return { revoked: true };
    },

    /* ---------- reviewing what a contractor has sent ----------------
       A proposal is read as a diff, not as a list of new numbers. Six
       percent across eleven lines is a conversation; the same rise as
       eleven unlabelled figures is not.

       The blast radius is the other half. For each line they want to
       change, this says which live jobs use it and which of those
       froze the old rate. Usually the answer is "none affected", and
       seeing that is what makes approving quick — the protection
       already exists, this just shows it is working. */
    reviewProposal(cid) {
      const c = getContractor(cid);
      if (!c || !c.proposal) return null;
      const p = c.proposal;
      const pct = (from, to) => from > 0
        ? Math.round(((to - from) / from) * 1000) / 10 : null;

      const rows = Object.entries(p.lines || {}).map(([iid, want]) => {
        const i = getRateItem(cid, iid);
        if (!i) return null;
        const row = { id: iid, name: i.name, unit: i.unit, remove: !!want.remove,
          changes: [] };
        if (want.remove) {
          row.changes.push({ field: 'remove', was: i.name, now: 'Remove this line' });
        } else {
          if (want.rate !== undefined && want.rate !== i.rate) {
            row.changes.push({ field: 'rate', was: i.rate, now: want.rate,
              pct: pct(i.rate, want.rate) });
          }
          if (want.name !== undefined && want.name !== i.name) {
            row.changes.push({ field: 'name', was: i.name, now: want.name });
          }
          if (want.unit !== undefined && want.unit !== i.unit) {
            row.changes.push({ field: 'unit', was: i.unit, now: want.unit });
          }
          if (want.desc !== undefined && want.desc !== (i.desc || '')) {
            row.changes.push({ field: 'desc', was: i.desc || '', now: want.desc });
          }
          if (want.attendance !== undefined && want.attendance !== !!i.attendance) {
            row.changes.push({ field: 'attendance', was: !!i.attendance, now: want.attendance });
          }
        }
        /* Which jobs this line is on, and whether they are protected.
           A frozen line cannot move, which is the whole point of
           freezing — so the number that matters is the unfrozen one. */
        const used = [];
        jobs.filter(j => j.status === 'active').forEach(j => {
          Object.entries(j.sections || {}).forEach(([key, sec]) => {
            if (!sec || sec.contractorId !== cid) return;
            if (!(sec.lines || {})[iid]) return;
            used.push({ jobId: j.id, customer: j.cust.name, on: j.cust.moveDate,
              frozen: !!(sec.frozen && sec.frozen[iid]), section: key,
              quoted: (j.stage || 0) >= 3 });
          });
        });
        row.used = used;
        row.atRisk = used.filter(u => !u.frozen && u.quoted);
        return row.changes.length ? row : null;
      }).filter(Boolean);

      /* What this would have done to the last few jobs of theirs, as
         one figure. The honest way to read a rate rise. */
      const recent = jobs.filter(j => j.status === 'active'
          && Object.values(j.sections || {}).some(s => s && s.contractorId === cid))
        .slice(0, 5);
      let wasTotal = 0, nowTotal = 0;
      recent.forEach(j => {
        Object.values(j.sections || {}).forEach(sec => {
          if (!sec || sec.contractorId !== cid) return;
          Object.entries(sec.lines || {}).forEach(([iid, qty]) => {
            const i = getRateItem(cid, iid);
            if (!i) return;
            const want = (p.lines || {})[iid] || {};
            const to = want.remove ? 0
              : (want.rate !== undefined ? want.rate : i.rate);
            wasTotal += qty * i.rate;
            nowTotal += qty * to;
          });
        });
      });

      return {
        contractor: { id: c.id, name: c.name },
        at: p.at, note: p.note || '', from: p.from || '',
        rows,
        added: (p.added || []).map(a => Object.assign({}, a)),
        details: Object.entries(p.details || {}).map(([field, now]) => ({
          field,
          was: field === 'services' ? (c.services || [])
            : field === 'areas' ? (c.areas || [])
            : (c[field] || ''),
          now,
          /* The two that are a fraud risk rather than an admin update:
             payments go to the bank account, and job orders go to the
             email address. Flagged so they are never waved through. */
          sensitive: field === 'bank' || field === 'email'
        })),
        jobsAtRisk: rows.reduce((n, r) => n + r.atRisk.length, 0),
        onRecent: { jobs: recent.length, was: round2(wasTotal), now: round2(nowTotal),
          pct: wasTotal > 0 ? Math.round(((nowTotal - wasTotal) / wasTotal) * 1000) / 10 : null }
      };
    },

    /* Approve the whole thing, or the parts named. A proposal is
       applied through the same setters the panel itself uses, so a
       contractor cannot reach anything Dan could not. */
    approveProposal(cid, byOwner, only) {
      if (!can(byOwner, 'rates')) return { error: 'Partners only.' };
      const c = getContractor(cid);
      if (!c || !c.proposal) return { error: 'There is nothing to approve.' };
      const p = c.proposal;
      const pick = Array.isArray(only) ? new Set(only) : null;
      const want = k => !pick || pick.has(k);
      const done = [];

      Object.entries(p.lines || {}).forEach(([iid, v]) => {
        if (!want('line:' + iid)) return;
        const i = getRateItem(cid, iid);
        if (!i) return;
        if (v.remove) {
          this.removeRateItem(cid, iid);
          done.push(`removed ${i.name}`);
          return;
        }
        if (v.name !== undefined) this.setItemName(cid, iid, v.name);
        if (v.rate !== undefined) { i.rate = v.rate; }
        if (v.unit !== undefined) { i.unit = String(v.unit).slice(0, 40); }
        if (v.desc !== undefined) this.setItemDesc(cid, iid, v.desc);
        if (v.attendance !== undefined) this.setItemAttendance(cid, iid, v.attendance);
        done.push(i.name);
      });

      (p.added || []).forEach((a, n) => {
        if (!want('add:' + n)) return;
        this.addRateItem(cid, { section: a.section, name: a.name, unit: a.unit,
          type: a.type, rate: a.rate, desc: a.desc, attendance: a.attendance });
        done.push(`added ${a.name}`);
      });

      Object.entries(p.details || {}).forEach(([field, value]) => {
        if (!want('detail:' + field)) return;
        if (field === 'services') {
          /* Dropping a service they still have lines in would orphan
             those lines, so the existing guard decides. */
          const r = this.updateContractor(cid, Object.assign({}, c, { services: value }));
          if (!r.error) done.push('services');
          return;
        }
        c[field] = value;
        done.push(field);
      });

      /* Only what was approved leaves the proposal. The rest stays
         pending, so answering half of it is a real option rather than
         an all-or-nothing choice. */
      if (!pick) {
        delete c.proposal;
      } else {
        const left = { at: p.at, note: p.note, from: p.from, lines: {}, added: [], details: {} };
        Object.entries(p.lines || {}).forEach(([iid, v]) => {
          if (!pick.has('line:' + iid)) left.lines[iid] = v;
        });
        (p.added || []).forEach((a, n) => { if (!pick.has('add:' + n)) left.added.push(a); });
        Object.entries(p.details || {}).forEach(([f, v]) => {
          if (!pick.has('detail:' + f)) left.details[f] = v;
        });
        const empty = !Object.keys(left.lines).length && !left.added.length
          && !Object.keys(left.details).length;
        if (empty) delete c.proposal; else c.proposal = left;
      }
      saveContractor(c);
      return { applied: done, pending: !!c.proposal };
    },

    rejectProposal(cid, byOwner, why) {
      if (!can(byOwner, 'rates')) return { error: 'Partners only.' };
      const c = getContractor(cid);
      if (!c || !c.proposal) return { error: 'There is nothing to reject.' };
      /* Kept rather than deleted, so there is a record of what was
         asked for and what was said. A rate conversation that happens
         twice a year needs a memory. */
      c.lastRejected = { at: new Date().toISOString(), by: byOwner,
        why: String(why || '').trim().slice(0, 400), proposal: c.proposal };
      delete c.proposal;
      saveContractor(c);
      return { rejected: true };
    },

    /* Jobs an agency asked for through the portal and nobody has
       scoped yet. There is no "seen" flag on purpose: the count clears
       itself the moment the job moves off stage 0, so it can never sit
       there saying 3 because somebody forgot to tick something. */
    newRequests: () => jobs.filter(j => j && j.requested && (j.stage || 0) === 0
        && j.status === 'active')
      .map(j => ({ id: j.id, at: (j.requestedBy && j.requestedBy.at) || '',
        by: (j.requestedBy && j.requestedBy.name) || '',
        address: (j.cust && j.cust.address) || '',
        on: (j.cust && j.cust.moveDate) || '',
        services: (j.requested.services || []).slice() }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at))),

    pendingProposals: () => contractors.filter(c => c && c.proposal)
      .map(c => ({ id: c.id, name: c.name, at: c.proposal.at,
        lines: Object.keys(c.proposal.lines || {}).length
          + (c.proposal.added || []).length
          + Object.keys(c.proposal.details || {}).length })),

    hasContractorLink: cid => {
      const c = getContractor(cid);
      return !!(c && c.link && c.link.issuedAt);
    },

    /* ---------- the people at an agency ----------------------------
       One login per person, not one code per agency. You asked for one
       code and all their properties, and the second half of that is
       right — but a shared code cannot tell you WHO approved a quote,
       and cannot send the invoice to accounts and the day-of update to
       the property manager. Both of those were on your list, so the
       login is per person and the PORTFOLIO is per agency.

       These are not panel users and are deliberately a different kind
       of record. An outsider should never appear in your Users list,
       because that list is where you reason about who can see the
       money. */
    listClients: () => clients.slice(),
    agencyClients: agencyId => clients.filter(c => c.agencyId === agencyId),
    getClient: id => clients.find(c => c.id === id) || null,

    saveClient(fields, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      const name = String(fields.name || '').trim().slice(0, 120);
      const email = String(fields.email || '').trim().slice(0, 160);
      if (!name) return { error: 'They need a name.' };
      if (!emailKey(email)) return { error: 'A working email address, please — it is how they sign in.' };
      const agency = getAgency(fields.agencyId);
      if (!agency) return { error: 'Which agency are they at?' };

      let c = fields.id ? clients.find(x => x.id === fields.id) : null;
      const clash = clients.find(x => x.id !== (c && c.id) && emailKey(x.email) === emailKey(email));
      if (clash) return { error: `${clash.name} already signs in with that address.` };

      if (!c) {
        c = { id: 'p-' + Math.random().toString(36).slice(2, 10),
          created: isoDate(new Date()), active: true, lastSeen: '' };
        clients.push(c);
      }
      c.name = name;
      c.email = email;
      c.agencyId = agency.id;
      c.title = String(fields.title || '').trim().slice(0, 80);
      /* Who gets what. The portfolio manager wants the quote, accounts
         wants the invoice, the property manager wants the day-of
         update. Sending all three to one inbox is how your emails
         start getting filtered. */
      c.notify = {
        quotes: fields.notify ? !!fields.notify.quotes : true,
        invoices: fields.notify ? !!fields.notify.invoices : false,
        updates: fields.notify ? !!fields.notify.updates : true
      };
      if (fields.active !== undefined) c.active = !!fields.active;
      saveClient(c);
      return { client: c };
    },

    /* A code for one person at an agency. Same shape as a panel
       login's: six digits, hashed with the same work factor, shown
       once and never stored in a readable form.

       `codeSetAt` is what ends their existing sessions, so handing
       somebody a new code is also how you sign them out everywhere —
       the thing you actually want when a property manager leaves the
       agency and nobody told you. */
    async issueClientCode(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      const c = clients.find(x => x.id === id);
      if (!c) return { error: 'That person is no longer listed.' };
      const code = Session.newCode();
      const salt = Session.newSalt();
      c.codeSalt = salt;
      c.codeHash = await Session.hashCode(code, salt);
      c.codeSetAt = new Date().toISOString();
      c.codeSetBy = byOwner;
      c.active = true;
      saveClient(c);
      /* Returned once, to be read out once. */
      return { client: c, code };
    },

    hasClientCode: id => {
      const c = clients.find(x => x.id === id);
      return !!(c && c.codeHash && c.codeSalt);
    },

    /* Turning one off rather than deleting them: the quotes they
       approved still name them, and a deleted record would leave those
       approvals pointing at nobody. */
    setClientActive(id, on, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      const c = clients.find(x => x.id === id);
      if (!c) return { error: 'That person is no longer listed.' };
      c.active = !!on;
      saveClient(c);
      return { client: c };
    },

    /* ---------- agencies and properties ----------------------------
       The address as a thing that outlives its tenants. */
    listAgencies: () => agencies.slice(),
    listProperties: () => properties.slice(),
    getAgency, getProperty, propertyJobs, addressKey, findPropertyByAddress,

    saveAgency(fields, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      const name = String(fields.name || '').trim().slice(0, 120);
      if (!name) return { error: 'The agency needs a name.' };
      const a = (fields.id && getAgency(fields.id)) || null;
      if (a) {
        a.name = name;
        a.notes = String(fields.notes || '').trim().slice(0, 600);
        saveAgency(a);
        return { agency: a };
      }
      const made = { id: agencySlug(name), name,
        notes: String(fields.notes || '').trim().slice(0, 600),
        created: isoDate(new Date()) };
      agencies.push(made);
      saveAgency(made);
      return { agency: made };
    },

    saveProperty(fields, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      let p = fields.id ? getProperty(fields.id) : null;
      /* Editing an existing property keeps its address unless a new
         one is given. Demanding the address back on every edit meant
         that saving an access note either re-sent it or wiped it, and
         the address is the one field on this record that must not move
         by accident — it is the key the whole history hangs on. */
      const address = fields.address !== undefined
        ? String(fields.address || '').trim().slice(0, 200)
        : (p ? p.address : '');
      if (!address) return { error: 'A property needs an address.' };
      if (!p) {
        /* Never make a second record for an address that already has
           one: a split history is the failure this whole thing exists
           to prevent. */
        const clash = findPropertyByAddress(address);
        if (clash) return { error: `That is already ${clash.address}.`, property: clash };
        p = newPropertyRecord({ address });
        properties.push(p);
      } else if (addressKey(address) !== addressKey(p.address)) {
        const clash = findPropertyByAddress(address, p.id);
        if (clash) return { error: `That address is already ${clash.address}.`, property: clash };
      }
      p.address = address;
      if (fields.suburb !== undefined) p.suburb = String(fields.suburb || '').trim().slice(0, 80);
      if (fields.agencyId !== undefined) {
        p.agencyId = fields.agencyId && getAgency(fields.agencyId) ? fields.agencyId : null;
      }
      if (fields.access !== undefined) p.access = String(fields.access || '').trim().slice(0, 1000);
      if (fields.notes !== undefined) p.notes = String(fields.notes || '').trim().slice(0, 1000);
      saveProperty(p);
      return { property: p };
    },

    /* What this flat always needs, so nobody has to remember the oven
       again. Stored as the service keys plus a note, not as a priced
       scope: rates move, and a standing scope that carried old prices
       would quietly misquote the next tenancy. */
    setStandingScope(propertyId, sections, note, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      const p = getProperty(propertyId);
      if (!p) return { error: 'That property no longer exists.' };
      const keys = Array.isArray(sections)
        ? sections.filter(k => SERVICE_KEYS.includes(k)) : [];
      p.standing = { sections: keys, notes: String(note || '').trim().slice(0, 600) };
      saveProperty(p);
      return { property: p };
    },

    /* The property's own history, newest first — every tenancy you
       have turned around at that address, with what the bond did. */
    propertyHistory(propertyId) {
      const p = getProperty(propertyId);
      if (!p) return null;
      const rows = propertyJobs(propertyId)
        .filter(j => j.status !== 'cancelled')
        .map(j => {
          const care = this.aftercare(j.id) || {};
          return { jobId: j.id, on: j.cust.moveDate, tenant: j.cust.name,
            services: Object.keys(j.sections || {}),
            stage: j.stage, bond: care.bond || '', bondAmount: care.bondAmount || 0 };
        })
        .sort((a, b) => String(b.on).localeCompare(String(a.on)));
      const settled = rows.filter(r => r.bond && r.bond !== 'unknown' && r.bond !== 'na');
      return {
        property: p,
        agency: p.agencyId ? getAgency(p.agencyId) : null,
        jobs: rows,
        times: rows.length,
        bondBack: settled.filter(r => r.bond === 'returned').length,
        bondSettled: settled.length
      };
    },

    /* Link every existing job to a property. Jobs predate the record,
       so this is the same shape as the customer migration: worked out
       and shown for checking before anything is written. */
    planPropertyMigration() {
      const groups = [];
      jobs.filter(j => !j.propertyId).forEach(j => {
        const k = addressKey(j.cust.address);
        if (!k) return;
        let g = groups.find(x => x.key === k);
        if (!g) {
          const existing = findPropertyByAddress(j.cust.address);
          g = { key: k, address: j.cust.address, existing: existing ? existing.id : null,
            jobs: [] };
          groups.push(g);
        }
        /* Keep the longest spelling for the record: it is the one most
           likely to carry the suburb. */
        if (String(j.cust.address).length > String(g.address).length) g.address = j.cust.address;
        g.jobs.push(j.id);
      });
      return groups.sort((a, b) => b.jobs.length - a.jobs.length);
    },

    runPropertyMigration(plan, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Partners only.' };
      let made = 0, linked = 0;
      (plan || []).forEach(g => {
        let p = g.existing ? getProperty(g.existing) : findPropertyByAddress(g.address);
        if (!p) {
          p = newPropertyRecord({ address: g.address });
          properties.push(p);
          made++;
        }
        saveProperty(p);
        (g.jobs || []).forEach(id => {
          const j = getJob(id);
          if (!j || j.propertyId) return;
          j.propertyId = p.id;
          j.log.push(`Linked to the property record by ${byOwner}`);
          saveJobRecord(j);
          linked++;
        });
      });
      properties.sort((a, b) => String(a.address).localeCompare(String(b.address)));
      return { made, linked };
    },

    ROLES, roleOf, can, isReadOnly,
    /* The signed-in session's own role, which is what the UI should
       ask before drawing a button that writes. `roleOf` answers by
       name and so answers for anyone; this answers for whoever is
       actually here. */
    readOnlyNow: () => isReadOnly((window.__SESSION || {}).role),
    listUsers: () => users.filter(u => u.active).slice(),
    getUser: findUser,

    /* Adding someone is deliberately not the same as making them a
       partner: a new user can only be staff, and promoting them is a
       separate, explicit act. */
    /* A six-digit code, generated here, shown once, and stored only as
       a PBKDF2 hash. Nobody can read it back afterwards — not Rocky,
       not you. That is deliberate: a code you can look up is a code
       that can be looked up by whoever else gets in.

       Losing it is not a problem, because resetting is one tap. */
    async issueCode(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can set a code.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };

      const code = Session.newCode();
      const salt = Session.newSalt();
      u.codeSalt = salt;
      u.codeHash = await Session.hashCode(code, salt);
      u.codeSetAt = new Date().toISOString();
      u.codeSetBy = byOwner;
      queueSave('user', u.id, u);
      /* Returned once, to be shown once. Never stored in this shape. */
      return { user: u, code };
    },

    clearCode(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can clear a code.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };
      delete u.codeHash; delete u.codeSalt; delete u.codeSetAt; delete u.codeSetBy;
      queueSave('user', u.id, u);
      return { ok: true };
    },

    hasCode: id => {
      const u = users.find(x => x.id === id);
      return !!(u && u.codeHash && u.codeSalt);
    },

    /* A read-only key for a reader login, for scheduled tasks that
       cannot type a code. Shown once, stored only as a SHA-256 hash.
       Issuing a new one replaces the old one at once; so does
       revoking. The server refuses a key unless its login is an
       active reader, so changing the role also ends it. */
    async issueKey(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can issue a key.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };
      if (u.role !== 'reader') return { error: 'Keys are only for read-only logins.' };
      const key = Session.newReadKey(u.id);
      u.keyHash = await Session.hashKey(key.split('.')[2]);
      u.keySetAt = new Date().toISOString();
      u.keySetBy = byOwner;
      queueSave('user', u.id, u);
      return { user: u, key };
    },

    revokeKey(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can revoke a key.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };
      delete u.keyHash; delete u.keySetAt; delete u.keySetBy;
      queueSave('user', u.id, u);
      return { ok: true };
    },

    hasKey: id => {
      const u = users.find(x => x.id === id);
      return !!(u && u.keyHash);
    },

    addUser(name, role, byOwner) {
      const n = String(name || '').trim().slice(0, 60);
      if (!n) return { error: 'Give them a name.' };
      if (findUser(n)) return { error: 'Someone with that name already has a login.' };
      if (!ROLES[role]) return { error: 'Pick a role.' };
      /* Any login at all, not only a partner one. This used to guard
         the partner role alone, which left a staff member able to
         create a reader — a login that sees every rate, every cost
         and both partners' shares, which is precisely what a staff
         login is not shown. Handing out logins is a settings job. */
      if (!can(byOwner, 'settings')) {
        return { error: 'Only a partner can add a login.' };
      }
      const u = { id: 'u-' + Date.now().toString(36), name: n, role, active: true };
      users.push(u);
      queueSave('user', u.id, u);
      return { user: u };
    },

    setUserRole(id, role, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can change roles.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };
      if (!ROLES[role]) return { error: 'Pick a role.' };
      if (OWNERS.indexOf(u.name) !== -1 && role !== 'partner') {
        return { error: u.name + ' is a partner in the business — that cannot be set from here.' };
      }
      u.role = role;
      queueSave('user', u.id, u);
      return { user: u };
    },

    removeUser(id, byOwner) {
      if (!can(byOwner, 'settings')) return { error: 'Only a partner can remove a login.' };
      const u = users.find(x => x.id === id);
      if (!u) return { error: 'No such login.' };
      if (OWNERS.indexOf(u.name) !== -1) {
        return { error: u.name + ' is a partner and cannot be removed.' };
      }
      /* Deactivated rather than deleted: their name is on job history
         and signed-off work, and that has to keep making sense. */
      u.active = false;
      queueSave('user', u.id, u);
      return { ok: true };
    },

    /* ---------- the audit trail -------------------------------------------
       Assembled from what the panel already records rather than kept as
       a second copy: job history, money entries and issued documents,
       merged and sorted. One place to answer "who changed that, and
       when" — which matters a great deal more once someone other than
       the two of you has a login. */
    auditTrail({ from, to, who, q } = {}) {
      const rows = [];
      const push = (at, user, what, where, kind) =>
        rows.push({ at, user: user || '—', what, where, kind });

      jobs.forEach(j => (j.log || []).forEach((text, i) => {
        /* Job history lines carry the person inside the sentence, which
           is how they were written to read on the job. Pull the name
           back out where one of the known users appears in it. */
        const u = users.find(x => text.indexOf(x.name) !== -1);
        push(j.updatedAt || j.cust.moveDate || '', u ? u.name : '', text, j.id, 'job');
      }));

      expenses.forEach(x => push(x.date, x.by,
        `Expense: ${x.what} — ${fmtMoney(x.amount)}`, 'Money', 'expense'));
      trips.forEach(t => push(t.date, t.by,
        `Trip: ${t.purpose} — ${t.km} km`, 'Money', 'trip'));
      assets.forEach(a => push(a.date, a.by,
        `Asset: ${a.what} — ${fmtMoney(a.cost)}`, 'Money', 'asset'));
      hoursLog.forEach(h => push(h.date, h.by,
        `Hours: ${h.hours}h — ${h.what}`, 'Money', 'hours'));
      documents.forEach(d => push(isoDate(new Date(d.issuedAt || Date.now())), d.issuedBy,
        `${(Docs.TYPES[d.type] || {}).label || d.type} ${d.no} issued` +
        (d.voided ? ' (later voided)' : ''), d.jobId, 'document'));

      const needle = String(q || '').trim().toLowerCase();
      return rows
        .filter(r => (!from || r.at >= from) && (!to || r.at <= to))
        .filter(r => !who || who === 'all' || r.user === who)
        .filter(r => !needle ||
          (r.what + ' ' + r.where + ' ' + r.user).toLowerCase().indexOf(needle) !== -1)
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    },

    VISIT_OUTCOMES, KEY_HOLDERS, EXPENSE_CATEGORIES, EXPENSE_KEYS,

    /* ---- contractors --------------------------------------------- */
    listContractors: () => contractors.slice(),
    getContractor, contractorsCovering, getRateItem, getScorecard,

    addContractor(fields) {
      const c = { id: slug(fields.name), ...fields, strikes: 0,
        hist: { sent: 0, acc: 0, dec: 0, sil: 0, hrs: 0 }, items: [] };
      contractors.push(c);
      saveContractor(c);
      return c;
    },
    updateContractor(id, fields) {
      const c = getContractor(id);
      const dropped = c.services.filter(k => !fields.services.includes(k) && c.items.some(i => i.section === k));
      if (dropped.length) {
        return { error: `Remove the ${dropped.map(k => SERVICES[k]).join(' and ')} items first` };
      }
      Object.assign(c, fields);
      saveContractor(c);
      return { ok: true, contractor: c };
    },
    deleteContractor(id) {
      contractors = contractors.filter(c => c.id !== id);
      removeRecord('contractor', id);
    },
    addRateItem(cid, { section, name, unit, type, rate, cat, desc, attendance, shown }) {
      const c = getContractor(cid);
      /* Pass-through unless told otherwise. A new item wrongly counted
         as our own labour would overstate the partners' profit, which
         is the error worth avoiding. */
      const i = { id: 'i' + rid(), section, name, unit, type, rate: Math.max(0, Number(rate) || 0) };
      /* What the customer is told this line buys, in their language —
         "walls spot-cleaned, skirtings and door frames, wardrobes
         inside and out" rather than "Bedroom". The documents that
         explain a job read this; the ones that just price it ignore it. */
      if (desc) i.desc = String(desc).slice(0, 400);
      /* Two names for one line.

         `name` is the one on the rate card, and it exists so Dan can
         tell at a glance which supplier to ring: "Van Rent - CityHop",
         "van Rent - Usave Jumbo". That is the whole point of it, and
         it would be worse than useless as "Van hire".

         `shown` is what the customer reads. A quote naming the hire
         company tells the student exactly who to go and hire the van
         from themselves, and the supplier list is the one thing a
         competitor would most like to have. So the document says
         "Van hire, by the hour" and the panel still says CityHop.

         Nothing is lost when `shown` is absent: the line simply reads
         as it always did. */
      if (shown) i.shown = String(shown).trim().slice(0, 120);
      /* A charge for turning up rather than for work done: a call-out
         fee, a minimum charge, a truck to site. These are what the
         customer queries — "$400 to come out and do the job" — so the
         formats need to know which lines they are in order to fold
         them in, group them, or name them honestly. */
      if (attendance) i.attendance = true;
      if (c && c.isUs) i.cat = cat === 'labour' ? 'labour' : 'pass';
      c.items.push(i);
      saveContractor(c);
      return i;
    },

    ITEM_CATS,
    /* Which side of the line a rate item sits on. Only meaningful on a
       contractor that is us. */
    setItemCat(cid, iid, cat) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      if (!c.isUs) return { error: 'This only applies to a contractor marked as us.' };
      const i = getRateItem(cid, iid);
      if (!i) return { error: 'That rate item no longer exists.' };
      if (!ITEM_CATS[cat]) return { error: 'Choose our labour or pass-through.' };
      i.cat = cat;
      saveContractor(c);
      return { item: i };
    },

    /* What this line buys, told to the customer. Jobs already priced
       keep the wording they froze: a document that went out saying one
       thing must not start saying another because the rate card was
       tidied up afterwards. */
    setItemDesc(cid, iid, desc) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const i = getRateItem(cid, iid);
      if (!i) return { error: 'That rate item no longer exists.' };
      const t = String(desc || '').trim().slice(0, 400);
      if (t) i.desc = t; else delete i.desc;
      saveContractor(c);
      return { item: i };
    },

    /* Renaming the line on the rate card. There was no way to do this,
       so a line typed as "10 pack new cost" stayed that for good and
       the only way out was to delete it and lose its history.

       Safe to do at any time: a priced job froze its own copy of the
       name, so no paperwork that has gone out moves. */
    setItemName(cid, iid, name) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const i = getRateItem(cid, iid);
      if (!i) return { error: 'That rate item no longer exists.' };
      const t = String(name || '').trim().slice(0, 120);
      if (!t) return { error: 'A line needs a name.' };
      i.name = t;
      /* If the customer name now matches, it is no longer a second
         name — it is the same name in two places waiting to drift. */
      if (i.shown === t) delete i.shown;
      saveContractor(c);
      return { item: i };
    },

    /* The name the customer reads, when it should differ from the one
       on the rate card. Same protection as the description: a job
       already priced keeps the name it froze. */
    setItemShown(cid, iid, shown) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const i = getRateItem(cid, iid);
      if (!i) return { error: 'That rate item no longer exists.' };
      const t = String(shown || '').trim().slice(0, 120);
      /* The same words twice is not two names, it is one name typed
         in two places that can then drift apart. */
      if (t && t !== i.name) i.shown = t; else delete i.shown;
      saveContractor(c);
      return { item: i };
    },

    /* What a line is called wherever a customer can see it. One place,
       so a document, a format and a preview can never disagree. */
    customerName: i => (i && i.shown) || (i && i.name) || '',

    /* Whether this line is a charge for turning up rather than for
       work done. */
    setItemAttendance(cid, iid, on) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      const i = getRateItem(cid, iid);
      if (!i) return { error: 'That rate item no longer exists.' };
      if (on) i.attendance = true; else delete i.attendance;
      saveContractor(c);
      return { item: i };
    },

    /* Marking a contractor as us. Turning it on gives every item on
       the rate card a category to sit in; turning it off takes the
       whole idea away again. Jobs already locked keep what they
       locked either way. */
    setIsUs(cid, on, byOwner) {
      const c = getContractor(cid);
      if (!c) return { error: 'That contractor no longer exists.' };
      c.isUs = !!on;
      if (c.isUs) c.items.forEach(i => { if (!ITEM_CATS[i.cat]) i.cat = 'pass'; });
      else c.items.forEach(i => { delete i.cat; });
      saveContractor(c);
      return { contractor: c };
    },

    /* ---- putting the split right on jobs already locked ------------
       Two situations, one repair. A job locked before the split
       existed has frozen lines with no `us` or `cat`, so the whole US
       order reads as a cost. And a job split while a category was set
       wrongly carries that mistake until it is redone — which is what
       happened here: Distance and Personal Vehicle Costs were marked
       as our own labour, so $36 of real outgoings was counted as
       partner profit.

       This deliberately overrides the price lock, for the CATEGORY
       only. The lock exists so a job already quoted does not move when
       a rate card is edited, and it still holds for every figure the
       customer sees: each line keeps the rate it locked at, so the
       price does not change by a cent. What is redone is only which
       side of our own books each line sits on, which the customer was
       never quoted. It runs when asked and never on its own, for
       exactly that reason. */
    /* Jobs whose recorded split does not match what the categories now
       say — either because they locked before the split existed, or
       because a category was set wrongly and has since been corrected.
       Both need the same repair, so they are one list. */
    unsplitUsJobs() {
      return jobs.filter(j => Object.values(j.sections).some(sec => {
        if (!sec.contractorId || !isUsContractor(sec.contractorId)) return false;
        return Object.entries(sec.frozen || {}).some(([iid, f]) => {
          if (!f || isOneOff(f)) return false;
          if (!f.us) return true;                       // never split
          const card = cardItemFor(sec, iid, f);
          return card && itemCat(card) !== f.cat;       // split differently now
        });
      })).map(j => ({ id: j.id, name: j.cust.name, status: j.status }));
    },

    reSplitUsJobs(byOwner) {
      const touched = [];
      jobs.forEach(j => {
        const was = jobSplit(j);
        let changed = false;
        Object.values(j.sections).forEach(sec => {
          if (!sec.contractorId || !isUsContractor(sec.contractorId)) return;
          Object.keys(sec.frozen || {}).forEach(iid => {
            const f = sec.frozen[iid];
            if (!f || isOneOff(f)) return;              // one-offs are never ours
            const card = cardItemFor(sec, iid, f);
            const cat = itemCat(card);
            if (f.us && f.cat === cat) return;          // already right
            f.us = true;
            f.cat = cat;
            changed = true;
          });
        });
        if (changed) {
          const now = jobSplit(j);
          j.log.push(`Our own labour on this job set to ${fmtMoney(now.labour)} of the ${fmtMoney(jobCost(j))} US total`
            + (was.labour !== now.labour ? ` (was ${fmtMoney(was.labour)})` : '')
            + `, by ${byOwner}. The rates and the customer's price are unchanged.`);
          saveJobRecord(j);
          touched.push({ id: j.id, before: was.labour, labour: now.labour, pass: now.pass });
        }
      });
      return touched;
    },

    /* The labour / pass-through split, for the screens. */
    jobSplit: jobOrId => {
      const j = typeof jobOrId === 'string' ? getJob(jobOrId) : jobOrId;
      return j ? jobSplit(j) : { labour: 0, pass: 0 };
    },
    sectionSplit,
    removeRateItem(cid, iid) {
      const c = getContractor(cid);
      c.items = c.items.filter(i => i.id !== iid);
      saveContractor(c);
    },
    setRate(cid, iid, rate) {
      const i = getRateItem(cid, iid);
      if (!i) return null;
      i.rate = Math.max(0, Number(rate) || 0);
      saveContractor(getContractor(cid));
      return i;
    },

    /* ---- templates ----------------------------------------------- */
    listTemplates: () => templates.slice(),
    getTemplate,
    saveTemplate(id, { subject, body }) {
      const t = getTemplate(id);
      if (!t) return null;
      t.subject = subject;
      t.body = body;
      queueSave('template', id, t);
      return t;
    },

    /* ---- alerts -------------------------------------------------- */
    getAlerts: forOwner => alerts.filter(a => a.to.includes(forOwner)),
    alertIndex: a => alerts.indexOf(a),
    alertAt: ix => alerts[ix] || null,
    unreadCount: forOwner => alerts.filter(a => a.to.includes(forOwner) && !a.readBy.includes(forOwner)).length,
    markAlertRead(ix, forOwner) {
      const a = alerts[ix];
      if (a && !a.readBy.includes(forOwner)) {
        a.readBy.push(forOwner);
        queueSave('alert', a.id, a);
      }
      return a;
    },
    markAllAlertsRead(forOwner) {
      alerts.filter(a => a.to.includes(forOwner)).forEach(a => {
        if (!a.readBy.includes(forOwner)) {
          a.readBy.push(forOwner);
          queueSave('alert', a.id, a);
        }
      });
    },
    getAlertSettings: forOwner => alertSettings[forOwner],
    setAlertType(forOwner, type, on) { alertSettings[forOwner].types[type] = on; saveSettings(); },
    setAlertScope(forOwner, mineOnly) { alertSettings[forOwner].mineOnly = mineOnly; saveSettings(); },

    /* ---- what needs you today -----------------------------------
       The one screen that matters in a busy week. Everything here is
       something going wrong or about to, in the order it will bite. */
    getAttention(forOwner, mineOnly = false) {
      const today = startOfDay(new Date());
      const out = [];
      const mine = j => !mineOnly || j.owner === forOwner;

      jobs.filter(j => j.status === 'active' && mine(j)).forEach(j => {
        const movesOn = parseDate(j.cust.moveDate);
        const daysToJob = Math.round((movesOn - today) / 864e5);

        /* A visit that did not come off. Urgent when the job date is
           close, because the window to get back out there is closing
           and nothing is priced yet. */
        const vis = jobVisit(j);
        if (vis.outcome === 'noaccess' || vis.outcome === 'revisit') {
          const soon = isFinite(daysToJob) && daysToJob <= 7;
          out.push({ urgency: soon ? 0 : 1, jobId: j.id,
            what: vis.outcome === 'noaccess'
              ? `Couldn't get in at ${j.cust.name}'s`
              : `${j.cust.name}'s walk-through isn't finished`,
            detail: (vis.outcome === 'noaccess'
              ? vis.reason
              : vis.outstanding.join('; ')) +
              (isFinite(daysToJob) && daysToJob >= 0
                ? ` · they move out in ${daysToJob} day${daysToJob === 1 ? '' : 's'}`
                : ''),
            action: 'Re-book' });
        }

        // contractors who have gone quiet past their reply date
        livePos(j).filter(p => p.status === 'awaiting').forEach(p => {
          const due = startOfDay(parseDate(p.due));
          if (due <= today) {
            const over = Math.round((today - due) / 864e5);
            out.push({ urgency: over > 0 ? 0 : 1, jobId: j.id,
              what: `${getContractor(p.contractorId)?.name || 'Contractor'} hasn't replied to ${p.no}`,
              detail: over > 0 ? `Reply was due ${over} day${over === 1 ? '' : 's'} ago. Chase them or send it elsewhere.`
                               : 'Reply is due today.',
              action: 'Chase' });
          }
        });

        // a job happening tomorrow where someone hasn't confirmed
        if (j.stage === 6 && daysToJob >= 0 && daysToJob <= 1) {
          const unconfirmed = livePos(j).filter(p => p.status !== 'accepted' && p.status !== 'done');
          if (unconfirmed.length) {
            out.push({ urgency: 0, jobId: j.id,
              what: `${j.cust.name}'s job is ${daysToJob === 0 ? 'today' : 'tomorrow'} and ${unconfirmed.length} contractor${unconfirmed.length === 1 ? " hasn't" : "s haven't"} confirmed`,
              detail: unconfirmed.map(p => `${getContractor(p.contractorId)?.name || '?'} (${p.no})`).join(', '),
              action: 'Open' });
          }
        }

        // money due, or already late
        if (j.stage >= 2 && j.stage <= 4) {
          const t = paymentTerms(j);
          const due = startOfDay(t.due);
          const days = Math.round((due - today) / 864e5);
          if (days <= 2) {
            out.push({ urgency: days < 0 ? 0 : 1, jobId: j.id,
              what: `${t.kind} of ${fmtMoney(t.amount)} from ${j.cust.name} ${days < 0 ? 'is overdue' : days === 0 ? 'is due today' : `is due in ${days} day${days === 1 ? '' : 's'}`}`,
              detail: days < 0 ? "The job doesn't go ahead until this is paid." : 'Chase it if it hasn\u2019t come through.',
              action: 'Open' });
          }
        }

        // everything done, waiting on you to sign it off
        if (j.stage === 6 && livePos(j).length && livePos(j).every(p => p.status === 'done')) {
          out.push({ urgency: 1, jobId: j.id,
            what: `${j.cust.name} is finished and needs signing off`,
            detail: 'Check the photos, confirm with the customer, then sign it off.',
            action: 'Sign off' });
        }

        // entered but never scoped, and the move is close
        if (j.stage === 0 && daysToJob >= 0 && daysToJob <= 10) {
          out.push({ urgency: daysToJob <= 4 ? 0 : 2, jobId: j.id,
            what: `${j.cust.name} hasn't been scoped and moves in ${daysToJob} day${daysToJob === 1 ? '' : 's'}`,
            detail: 'Book a time to walk through the property.',
            action: 'Open' });
        }

        // paid, but the contractors still haven't been told
        if (j.stage === 5) {
          out.push({ urgency: daysToJob <= 3 ? 0 : 1, jobId: j.id,
            what: `${j.cust.name} has paid but the job orders haven't gone out`,
            detail: `Job is ${fmtDate(j.cust.moveDate)}. Send the orders to your contractors.`,
            action: 'Open' });
        }
      });

      /* Priced but still missing the details a quote needs. */
      jobs.filter(j => j.status === 'active' && mine(j) && jobCost(j) && (!j.cust.address || !j.cust.moveDate))
        .forEach(j => {
          const missing = [!j.cust.address && 'an address', !j.cust.moveDate && 'a date'].filter(Boolean).join(' and ');
          out.push({ urgency: 2, jobId: j.id,
            what: `${j.cust.name} is priced but has no ${missing}`,
            detail: 'An estimate can go out without it. A quote, an invoice and a place on the calendar cannot.',
            action: 'Open' });
        });

      /* Documents waiting on you. These are the hand-offs the panel
         deliberately does not do by itself: nothing reaches a customer
         without someone pressing the button. */
      jobs.filter(j => j.status === 'active' && mine(j)).forEach(j => {
        if (!jobCost(j)) return;
        const plan = paymentPlan(j);

        // accepted, but the deposit invoice hasn't gone
        if (getAcceptance(j.id) && !latestDoc(j.id, 'invoice')) {
          const first = plan.schedule[0];
          out.push({ urgency: 1, jobId: j.id,
            what: `${j.cust.name} accepted — the first invoice hasn't gone out`,
            detail: !this.bankReady()
              ? 'Add the bank account under Settings first — an invoice without it cannot be paid.'
              : first.due
                ? `${fmtMoney(first.amount)} due ${fmtDate(first.due)}. Issue it from the job.`
                : `${fmtMoney(first.amount)}. Set the job date first, then issue it.`,
            action: 'Open' });
        }

        // an issued invoice that hasn't been paid by its date
        liveDocs(j.id).filter(d => d.type === 'invoice' && !isInstalmentPaid(j, d.instalment || 'deposit'))
          .forEach(d => {
            if (!d.dueDate) return;
            const days = Math.round((startOfDay(parseDate(d.dueDate)) - today) / 864e5);
            if (days <= 2) {
              out.push({ urgency: days < 0 ? 0 : 1, jobId: j.id,
                what: `${d.no} for ${j.cust.name} ${days < 0 ? 'is overdue' : days === 0 ? 'is due today' : `is due in ${days} day${days === 1 ? '' : 's'}`}`,
                detail: `${fmtMoney(d.amountDue)}. Check your bank, then record it on the job.`,
                action: 'Open' });
            }
          });

        // the balance invoice's turn has come round
        // An undated job has a schedule with no due dates on it.
        const bal = plan.schedule.find(x => x.key === 'balance' && x.due);
        if (bal && !isInstalmentPaid(j, 'balance')
            && !liveDocs(j.id).some(d => d.type === 'invoice' && d.instalment === 'balance')
            && startOfDay(parseDate(bal.due)) - today <= 3 * 864e5) {
          out.push({ urgency: 2, jobId: j.id,
            what: `${j.cust.name}'s balance invoice is due to go out`,
            detail: `${fmtMoney(bal.amount)}, payable ${fmtDate(bal.due)}. Issue it from the job.`,
            action: 'Open' });
        }
      });

      /* Standby jobs that have reached their move-out date. Low
         urgency on purpose — it is tidying, not work — but it has to
         appear somewhere or standby becomes a drawer things are never
         taken out of. */
      this.standbyDue().filter(mine).forEach(j => {
        const daysPast = Math.round((today - startOfDay(parseDate(j.cust.moveDate))) / 864e5);
        out.push({ urgency: 3, jobId: j.id,
          what: `${j.cust.name} was on standby and their move-out date has passed`,
          detail: daysPast > 0
            ? `Moved out ${daysPast} day${daysPast === 1 ? '' : 's'} ago. If you never heard from them, mark it cancelled.`
            : 'They move out today. If you never heard from them, mark it cancelled.',
          action: 'Open' });
      });

      return out.sort((a, b) => a.urgency - b.urgency);
    },

    /* ---- what the business actually made --------------------------
       Two different questions that look like one. WORK DONE is by job
       date: what you sold that month and what it cost you. CASH IN is
       by payment date: what actually landed. They rarely match, because
       a deposit arrives before the job and a balance two weeks after,
       so they are reported separately rather than averaged into
       something that is true of neither. */
    /* ---------- expenses ----------------------------------------------
       What the business spends on itself. Contractor payments are not
       in here: those come off the jobs, so entering them again would
       double-count the largest cost you have. */
    listExpenses(fromISO, toISO) {
      return expenses
        .filter(x => (!fromISO || x.date >= fromISO) && (!toISO || x.date <= toISO))
        .slice()
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    },
    getExpense: id => expenses.find(x => x.id === id) || null,

    saveExpense(fields, byOwner) {
      const cat = EXPENSE_CATEGORIES[fields.category];
      if (!cat || cat.auto) return { error: 'Pick a category.' };

      const amount = Number(fields.amount);
      if (!isFinite(amount) || amount <= 0) return { error: 'Enter an amount above $0.' };
      if (amount > 1000000) return { error: 'That amount looks wrong. Enter it in dollars.' };

      const date = String(fields.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Pick a date.' };

      let share = fields.share === undefined || fields.share === '' ? cat.share : Number(fields.share);
      if (!isFinite(share) || share < 0 || share > 1) return { error: 'Business share has to be between 0% and 100%.' };

      const what = String(fields.what || '').trim().slice(0, 120);
      if (!what) return { error: 'Say what it was for — future-you reading a bank statement will not remember.' };

      const existing = fields.id ? expenses.find(x => x.id === fields.id) : null;
      const x = existing || { id: 'E-' + Date.now().toString(36), createdAt: new Date().toISOString() };
      /* Which account the money actually came out of. It changes
         nothing about the deduction — a cost is a cost whoever's card
         it went on — but it decides whether the business account is
         down by it, and whether the business owes a partner for it. */
      const paidBy = OWNERS.includes(fields.paidBy) ? fields.paidBy : 'business';
      Object.assign(x, {
        date, what, amount, share, paidBy,
        category: fields.category,
        supplier: String(fields.supplier || '').trim().slice(0, 80),
        hasGst: fields.hasGst === undefined ? cat.gst : !!fields.hasGst,
        by: byOwner
      });
      if (!existing) expenses.push(x);
      expenses.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      queueSave('expense', x.id, x);
      return { expense: x, created: !existing };
    },

    /* ---------- money in and out of the account -----------------------
       Customer payments and contractor payments are tracked on the
       jobs. Everything else that moves the bank balance had nowhere to
       live, so the panel's idea of the balance drifted from the bank
       and nothing explained the difference. Four shapes cover it:

         drawing  a partner taking their share of the profit. Not a
                  cost and not deductible — it is them taking money
                  that was already theirs.
         float    money transferred out to a partner to spend on the
                  business. Still the business's money until it is
                  spent, so what has not been spent is owed back.
         return   a partner putting money back, including the leftover
                  of a float.
         fee      bank fees, interest, anything else the account does
                  on its own. */
    MOVEMENT_KINDS: {
      drawing: { label: 'Drawing', dir: -1, needsWho: true,
        note: 'A partner taking their share. Not an expense and not deductible.' },
      float:   { label: 'Transferred out to spend', dir: -1, needsWho: true,
        note: 'Still the business’s money until it is spent. What is left over is owed back.' },
      return:  { label: 'Paid back in', dir: 1, needsWho: true,
        note: 'A partner putting money back, including what is left of a float.' },
      /* The business settling up with a partner who paid for something
         off their own card. Money out, and it clears what they are
         owed — not a drawing, which is them taking profit. Keeping the
         two apart is the whole point of tracking who has drawn what. */
      reimburse: { label: 'Paid a partner back', dir: -1, needsWho: true,
        note: 'Settling up for something they paid for themselves. Not a drawing — it is their own money coming back.' },
      fee:     { label: 'Bank fee or charge', dir: -1, needsWho: false,
        note: 'What the account does on its own. Nobody enters these until the balance will not line up.' },
      /* Moving money between the business's own accounts — Main to
         Tax, say. Changes nothing about the total, which is why its
         direction is 0; it only changes which account holds what. */
      transfer: { label: 'Between our own accounts', dir: 0, needsWho: false, needsAccounts: true,
        note: 'Moving money from one of the business’s accounts to another. The total stays the same.' }
    },

    listMovements(fromISO, toISO) {
      return movements
        .filter(m => (!fromISO || m.date >= fromISO) && (!toISO || m.date <= toISO))
        .slice()
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    },

    saveMovement(fields, byOwner) {
      const kind = this.MOVEMENT_KINDS[fields.kind];
      if (!kind) return { error: 'Pick what the transfer was.' };

      const amount = Math.round((Number(fields.amount) || 0) * 100) / 100;
      if (!isFinite(amount) || amount <= 0) return { error: 'Enter an amount above $0.' };
      if (amount > 1000000) return { error: 'That amount looks wrong. Enter it in dollars.' };

      const date = String(fields.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Pick a date.' };
      const d = parseDate(date);
      if (!d || isoDate(d) !== date) return { error: 'That is not a real date.' };

      const who = String(fields.who || '').trim();
      if (kind.needsWho && !OWNERS.includes(who)) {
        return { error: 'Say which of you it was.' };
      }
      let from = '', to = '';
      if (kind.needsAccounts) {
        const ids = (business.accounts || []).map(a => a.id);
        if (ids.length < 2) return { error: 'Set up your bank accounts first (on this card).' };
        from = String(fields.from || ''); to = String(fields.to || '');
        if (!ids.includes(from) || !ids.includes(to)) return { error: 'Pick both accounts.' };
        if (from === to) return { error: 'Pick two different accounts.' };
      }

      const existing = fields.id ? movements.find(m => m.id === fields.id) : null;
      const m = existing || { id: 'M-' + rid(), createdAt: new Date().toISOString() };
      Object.assign(m, { kind: fields.kind, amount, date,
        who: kind.needsWho ? who : '', from, to,
        note: String(fields.note || '').trim().slice(0, 200), by: byOwner });
      if (!existing) movements.push(m);
      movements.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      queueSave('movement', m.id, m);
      return { movement: m, created: !existing };
    },

    deleteMovement(id) {
      movements = movements.filter(m => m.id !== id);
      removeRecord('movement', id);
      return { ok: true };
    },

    /* What each partner owes the business, or is owed by it. A float
       they are holding is the business's money; an expense they paid
       off their own card is theirs. Positive means they owe the
       business, negative means the business owes them. */
    partnerBalance(name) {
      const floats = movements.filter(m => m.who === name && m.kind === 'float')
        .reduce((t, m) => t + m.amount, 0);
      const back = movements.filter(m => m.who === name && m.kind === 'return')
        .reduce((t, m) => t + m.amount, 0);
      /* Settling up for what they paid out of their own pocket clears
         the debt, so it counts the same way a float does. */
      const paidBack = movements.filter(m => m.who === name && m.kind === 'reimburse')
        .reduce((t, m) => t + m.amount, 0);
      const theirs = expenses.filter(x => x.paidBy === name)
        .reduce((t, x) => t + Number(x.amount || 0), 0);
      return Math.round((floats + paidBack - back - theirs) * 100) / 100;
    },

    partnerBalances() {
      return OWNERS.map(name => ({ name, balance: this.partnerBalance(name) }))
        .filter(x => x.balance !== 0);
    },

    /* What should be sitting in the business account: every movement
       the panel knows about, netted. The number to hold a bank
       statement against. */
    expectedBalance() {
      const inFromCustomers = jobs.reduce((t, j) =>
        t + (j.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0), 0);
      const toContractors = this.paidOutTotal();
      /* Only what the business account actually paid for. An expense a
         partner put on their own card is a real cost, and is in the
         P&L, but it never left this account. */
      const ownExpenses = expenses.filter(x => !x.paidBy || x.paidBy === 'business')
        .reduce((t, x) => t + Number(x.amount || 0), 0);
      const moved = movements.reduce((t, m) =>
        t + m.amount * ((this.MOVEMENT_KINDS[m.kind] || {}).dir || 0), 0);
      const expected = Math.round(
        (inFromCustomers - toContractors - ownExpenses + moved) * 100) / 100;
      return { inFromCustomers, toContractors, ownExpenses, moved, expected,
        drawings: movements.filter(m => m.kind === 'drawing')
          .reduce((t, m) => t + m.amount, 0),
        floatsOut: movements.filter(m => m.kind === 'float')
          .reduce((t, m) => t + m.amount, 0) -
          movements.filter(m => m.kind === 'return').reduce((t, m) => t + m.amount, 0) };
    },

    deleteExpense(id) {
      expenses = expenses.filter(x => x.id !== id);
      removeRecord('expense', id);
      return { ok: true };
    },

    /* What an expense is actually worth: the business share, then the
       category's deductible rate (entertainment halves), and the GST
       stripped out if you are registered and the supplier charged it —
       you reclaim that separately, so it is not a cost. */
    expenseValue(x) {
      const cat = EXPENSE_CATEGORIES[x.category] || EXPENSE_CATEGORIES.other;
      const business = Number(x.amount) * Number(x.share);
      const gst = x.hasGst ? gstWithin(business) : 0;
      return {
        gross: Number(x.amount),
        business,
        gstClaim: gst,
        /* The figure that reduces taxable profit. */
        deductible: (business - gst) * cat.rate,
        personal: Number(x.amount) - business,
        halved: cat.rate < 1
      };
    },

    /* ---------- what each contractor was paid -----------------------------
       Their year in one line each. Useful to them, and the thing you
       want in front of you before renegotiating a rate card. */
    contractorYear(fromISO, toISO) {
      const totals = {};
      jobs.filter(j => j.status === 'active'
          && j.cust.moveDate >= fromISO && j.cust.moveDate <= toISO).forEach(j => {
        Object.entries(j.sections).forEach(([k, sec]) => {
          if (!sec.contractorId) return;
          const cost = sectionCost(sec);
          if (!cost) return;
          const c = getContractor(sec.contractorId);
          const row = totals[sec.contractorId] || (totals[sec.contractorId] = {
            id: sec.contractorId, name: c ? c.name : 'Contractor removed',
            gstNumber: (c && c.gstNumber) || '', gstRegistered: !!(c && c.gstRegistered),
            paid: 0, jobs: 0, services: new Set(),
            /* Our own row is split, so the table does not imply the
               partnership paid itself $595 of contractor money. */
            us: !!(c && c.isUs), labour: 0, pass: 0 });
          const d = sectionSplit(sec);
          row.paid += cost; row.labour += d.labour; row.pass += d.pass;
          row.jobs++; row.services.add(sectionLabel(k));
        });
      });
      return Object.values(totals)
        .map(r => Object.assign(r, { services: [...r.services].join(', ') }))
        .sort((a, b) => b.paid - a.paid);
    },

    /* ---------- the year-end pack -----------------------------------------
       One file for the accountant instead of a shoebox. Several
       sections in one CSV, because a single download that opens in
       anything beats four they have to be talked through. */
    yearEndCsv(fromISO, toISO) {
      const q = v => {
        const s = String(v ?? '');
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const line = a => a.map(q).join(',');
      const out = [];
      const pl = this.profitAndLoss(fromISO, toISO);
      const b = business;

      out.push(line([b.name + ' — year-end pack']));
      out.push(line(['Period', fromISO + ' to ' + toISO]));
      out.push(line(['NZBN', b.nzbn || '']));
      out.push(line(['GST', b.gstRegistered ? 'Registered ' + (b.gstNumber || '') : 'Not registered']));
      out.push(line(['Prepared', isoDate(new Date())]));
      out.push('');

      out.push(line(['SUMMARY']));
      out.push(line(['Income (excl GST)', pl.income.toFixed(2)]));
      out.push(line(['Contractor payments', pl.contractors.toFixed(2)]));
      out.push(line(['Other deductions', pl.expenseTotal.toFixed(2)]));
      out.push(line(['Net profit', pl.net.toFixed(2)]));
      OWNERS.forEach(o => out.push(line([o + ' — 50% share', (pl.net / OWNERS.length).toFixed(2)])));
      out.push('');

      out.push(line(['INCOME BY JOB']));
      out.push(line(['Job', 'Customer', 'Date', 'Address', 'Gross', 'GST', 'Net', 'Contractor cost']));
      jobs.filter(j => j.status === 'active' && j.cust.moveDate >= fromISO && j.cust.moveDate <= toISO)
        .sort((a, c) => String(a.cust.moveDate).localeCompare(String(c.cust.moveDate)))
        .forEach(j => {
          const cost = jobCost(j); if (!cost) return;
          const gross = customerPrice(cost, j), gst = gstWithin(gross);
          out.push(line([j.id, j.cust.name, j.cust.moveDate, j.cust.address,
            gross.toFixed(2), gst.toFixed(2), (gross - gst).toFixed(2), cost.toFixed(2)]));
        });
      out.push('');

      out.push(line(['EXPENSES']));
      out.push(line(['Date', 'Category', 'What', 'Supplier', 'Paid', 'Business share', 'GST claimed', 'Deductible']));
      this.listExpenses(fromISO, toISO).forEach(x => {
        const v = this.expenseValue(x);
        out.push(line([x.date, (EXPENSE_CATEGORIES[x.category] || {}).label || x.category,
          x.what, x.supplier || '', v.gross.toFixed(2), Math.round(x.share * 100) + '%',
          v.gstClaim.toFixed(2), v.deductible.toFixed(2)]));
      });
      out.push('');

      out.push(line(['CONTRACTOR PAYMENTS']));
      out.push(line(['Contractor', 'GST number', 'GST registered', 'Jobs', 'Services', 'Paid']));
      this.contractorYear(fromISO, toISO).forEach(r =>
        out.push(line([r.name, r.gstNumber, r.gstRegistered ? 'Yes' : 'No',
          r.jobs, r.services, r.paid.toFixed(2)])));
      out.push('');

      const veh = this.vehicleClaim(fromISO, toISO);
      if (veh.rows.length) {
        out.push(line(['VEHICLE LOG']));
        out.push(line(['Date', 'Purpose', 'Fuel', 'km', 'Claim']));
        veh.rows.slice().reverse().forEach(t =>
          out.push(line([t.date, t.purpose, t.fuel, t.km, t.amount.toFixed(2)])));
        out.push(line(['', '', '', veh.km, veh.claim.toFixed(2)]));
        out.push('');
      }

      const dep = this.depreciation(fromISO, toISO);
      if (dep.rows.length) {
        out.push(line(['ASSETS AND DEPRECIATION']));
        out.push(line(['Asset', 'Bought', 'Cost', 'Rate', 'Opening', 'This year', 'Closing']));
        dep.rows.forEach(a => out.push(line([a.what, a.date, a.cost.toFixed(2),
          Math.round(a.rate * 100) + '%', a.opening.toFixed(2),
          a.thisYear.toFixed(2), a.closing.toFixed(2)])));
        out.push('');
      }

      const hrs = this.listHours(fromISO, toISO);
      if (hrs.length) {
        out.push(line(['OWN HOURS (not a deduction — for your information)']));
        out.push(line(['Date', 'Who', 'Hours', 'What']));
        hrs.slice().reverse().forEach(h => out.push(line([h.date, h.owner, h.hours, h.what])));
        out.push('');
      }

      if (b.gstRegistered) {
        out.push(line(['GST BY PERIOD']));
        out.push(line(['Period', 'Supplies', 'Output GST', 'Claimable purchases', 'Input GST', 'Net']));
        this.gstPeriods(6).filter(p => p.to >= fromISO && p.from <= toISO).reverse().forEach(p => {
          const g = this.gstPosition(p.from, p.to);
          out.push(line([p.label.replace(' (still open)', ''), g.supplies.toFixed(2),
            g.outputGst.toFixed(2), g.purchases.toFixed(2), g.inputGst.toFixed(2), g.net.toFixed(2)]));
        });
        out.push('');
      }

      out.push(line(['Figures are the panel\'s own working, on the job date. Confirm the basis with your accountant.']));
      return out.join('\n');
    },

    /* ---------- refunds ---------------------------------------------------
       Money going back out. Three different things wear the same word,
       and they are not the same in the books:

         - the job shrank or went away. What they owed drops, and if
           you are GST registered the output GST on it drops too. That
           needs a credit note, which is the supply correction
           information IRD requires.
         - they simply paid too much, or twice. Nothing about the job
           changed; you are returning money that was never yours.

       `reduces` is which of those it is, and it is on the reason
       rather than left to be chosen, because getting it wrong quietly
       misstates a GST return. */
    REFUND_REASONS,

    refundPayment(jobId, { amount, reason, on, method, note }, byOwner) {
      const j = getJob(jobId);
      if (!j) return { error: 'That job no longer exists.' };

      const r = REFUND_REASONS[reason];
      if (!r) return { error: 'Say why the money is going back.' };

      const amt = Number(amount);
      if (!(amt > 0)) return { error: 'Enter the amount you are refunding.' };

      const paidGross = (j.payments || []).reduce((t, p) => t + Math.max(0, Number(p.amount) || 0), 0);
      const refundedSoFar = refundedTotal(j);
      const left = paidGross - refundedSoFar;
      if (amt > left + 0.001) {
        return left <= 0
          ? { error: 'Nothing has been paid on this job, so there is nothing to refund.' }
          : { error: `You can only refund what was actually paid. ${fmtMoney(left)} is left.` };
      }

      const when = on || isoDate(new Date());
      const pay = { id: rid(), amount: -amt, on: when,
        method: method || 'Bank transfer', refund: true, reason,
        reduces: r.reduces, note: String(note || '').trim().slice(0, 200), by: byOwner };
      if (!Array.isArray(j.payments)) j.payments = [];
      j.payments.push(pay);

      j.log.push(`${fmtMoney(amt)} refunded to ${j.cust.name} by ${byOwner} — ${r.label.toLowerCase()}` +
        (pay.note ? `: ${pay.note}` : ''));

      /* A job refunded in full for a cancellation is cancelled, not
         active. Leaving it active keeps it in the pipeline, on the
         Home screen and in the debtor figures, which is where a
         cancelled job quietly rots. */
      const nowNet = paidGross - refundedTotal(j);
      if (r.cancels && nowNet <= 0.001 && j.status === 'active') {
        j.status = 'cancelled';
        j.log.push(`Job marked cancelled — refunded in full by ${byOwner}`);
      }
      saveJobRecord(j);

      const res = issueDocument(jobId, 'credit', byOwner, {
        refunded: amt, refundedOn: when, method: pay.method,
        reasonLabel: r.label, why: pay.note || r.blurb,
        reducesSupply: r.reduces, paidGross,
        netPaid: paidGross - refundedTotal(j)
      });
      raiseAlert(j, 'pay', `${fmtMoney(amt)} refunded to ${j.cust.name} for ${j.id}`);
      return { payment: pay, credit: res.document || null, error: res.error };
    },

    /* What has gone back out on a job, and how much of it reduced what
       was owed rather than simply returning an overpayment. */
    refundSummary(jobId) {
      const j = getJob(jobId);
      if (!j) return { total: 0, credited: 0, rows: [] };
      const rows = (j.payments || []).filter(p => p.refund)
        .sort((a, b) => String(b.on).localeCompare(String(a.on)));
      return {
        total: refundedTotal(j),
        credited: jobCredits(j),
        rows: rows.map(p => Object.assign({}, p, {
          amount: Math.abs(p.amount),
          label: (REFUND_REASONS[p.reason] || {}).label || 'Refund'
        }))
      };
    },

    /* What the 48-hour rule on the receipt works out to for this job.
       Not applied automatically — the figure is yours to decide — but
       shown, because the policy is already on every receipt you send
       and ought to be in front of you when you set the number. */
    cancellationGuide(jobId) {
      const j = getJob(jobId);
      if (!j) return null;
      const paidGross = (j.payments || []).reduce((t, p) => t + Math.max(0, Number(p.amount) || 0), 0);
      const net = paidGross - refundedTotal(j);
      if (!j.cust.moveDate) return { paid: net, hours: null, full: net, policy: 'no-date' };
      const hours = (parseDate(j.cust.moveDate) - new Date()) / 36e5;
      const inside = hours < 48;
      return {
        paid: net, hours: Math.round(hours),
        full: net,
        /* "Up to 50%" is a ceiling, not a rule — the wording on the
           receipt says may, and the contractors may not have been
           committed at all. */
        reduced: Math.round(net * 0.5 * 100) / 100,
        policy: inside ? 'inside-48' : 'outside-48'
      };
    },

    /* ---------- aged debtors ---------------------------------------------
       Who owes you and for how long. A flat list of names tells you
       nothing about which one is in trouble: 90 days overdue is a
       different conversation from last Tuesday, and the buckets are
       what make that visible at a glance. */
    agedDebtors() {
      const now = startOfDay(new Date()), buckets = { current: [], d30: [], d60: [], d90: [] };
      jobs.filter(j => j.status === 'active' && jobCost(j)).forEach(j => {
        const owing = owingOn(j);
        if (!owing) return;
        /* Only count it as a debt once an invoice has actually gone
           out — a priced job nobody has been billed for is pipeline. */
        if (!liveDocs(j.id).some(d => d.type === 'invoice')) return;

        const terms = paymentTerms(j);
        /* paymentTerms hands back a Date on some paths and an ISO
           string on others, so normalise before doing arithmetic. */
        const raw = terms.balanceDue || terms.due || j.cust.moveDate;
        const dueDate = raw instanceof Date ? raw : (raw ? parseDate(raw) : null);
        const due = dueDate ? isoDate(dueDate) : '';
        const days = dueDate ? Math.floor((now - dueDate) / 864e5) : 0;
        const row = { job: j, owing, due, days };
        if (days <= 0) buckets.current.push(row);
        else if (days <= 30) buckets.d30.push(row);
        else if (days <= 60) buckets.d60.push(row);
        else buckets.d90.push(row);
      });
      const sum = a => a.reduce((t, r) => t + r.owing, 0);
      Object.values(buckets).forEach(a => a.sort((x, y) => y.days - x.days));
      return { buckets,
        totals: { current: sum(buckets.current), d30: sum(buckets.d30),
                  d60: sum(buckets.d60), d90: sum(buckets.d90) },
        total: sum(buckets.current) + sum(buckets.d30) + sum(buckets.d60) + sum(buckets.d90),
        overdue: sum(buckets.d30) + sum(buckets.d60) + sum(buckets.d90) };
    },

    /* ---------- what you owe contractors ----------------------------------
       The panel has always known this and never added it up. A job
       order a contractor has accepted is a commitment: you pay them
       whether or not the customer pays you, which is the whole risk of
       the principal model. */
    payables() {
      const now = startOfDay(new Date()), rows = [];
      /* Cancelled jobs are in here too. An order the contractor had
         already accepted is owed until they say otherwise, and that
         debt not appearing anywhere was the worst part of cancelling a
         job: you would pay it out of a figure that never showed it. */
      jobs.filter(j => j.status === 'active' || j.status === 'cancelled').forEach(j => {
        livePos(j).filter(p => p.status === 'accepted' || p.status === 'done').forEach(p => {
          const c = getContractor(p.contractorId);
          /* What is LEFT to pay, not what the order was for. This list
             said you owed the full amount for ever, however much had
             already gone out. */
          const owed = poOwed(j, p);
          const paid = poPaid(j, p);
          const amount = Math.max(0, owed - paid);
          if (!amount) return;
          /* Their terms run from the job, since that is when they
             invoice. 1 month and 14 days are the two we offer. */
          const base = j.cust.moveDate ? parseDate(j.cust.moveDate) : now;
          const days = /month/i.test(c?.terms || '') ? 30 : 14;
          const due = new Date(base); due.setDate(due.getDate() + days);
          rows.push({ jobId: j.id, po: p.no, customer: j.cust.name,
            contractor: c ? c.name : 'Contractor removed', contractorId: p.contractorId,
            service: sectionLabel(p.key), amount, owed, paid, due: isoDate(due),
            part: paid > 0,
            overdue: due < now, done: p.status === 'done',
            cancelled: j.status === 'cancelled',
            /* Flagged when the job is cancelled and nobody has said yet
               what this contractor is owed, so the figure is the full
               amount as a placeholder rather than a settled number. */
            unsettled: j.status === 'cancelled' && !p.standDown,
            fee: !!(p.standDown && p.standDown.outcome === 'fee') });
        });
      });
      rows.sort((a, b) => String(a.due).localeCompare(String(b.due)));
      const weekEnd = new Date(now); weekEnd.setDate(weekEnd.getDate() + 7);
      return { rows,
        total: rows.reduce((t, r) => t + r.amount, 0),
        thisWeek: rows.filter(r => parseDate(r.due) <= weekEnd).reduce((t, r) => t + r.amount, 0),
        overdue: rows.filter(r => r.overdue).reduce((t, r) => t + r.amount, 0) };
    },

    /* ---------- cash position ---------------------------------------------
       Money banked against money committed. The question it answers is
       the one that actually keeps you up: can I pay the contractors
       before the customers pay me? */
    cashPosition() {
      const banked = jobs.reduce((t, j) =>
        t + (j.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0), 0);
      const owedToYou = this.agedDebtors().total;
      const owedByYou = this.payables();
      /* Money that has actually left for contractors. Without this the
         worst case was computed from customer money in against the full
         contractor bill, counting payments already made on both sides
         and flattering the figure. */
      const paidOut = this.paidOutTotal();
      const inHand = banked - paidOut;
      return { banked, paidOut, inHand, owedToYou,
        owedByYou: owedByYou.total, dueThisWeek: owedByYou.thisWeek,
        /* What is left if everyone you still owe is paid and nobody who
           owes you has yet. The pessimistic number, deliberately. */
        worstCase: inHand - owedByYou.total,
        expected: inHand + owedToYou - owedByYou.total };
    },

    /* ---------- vehicle log ---------------------------------------------
       Site visits are the mileage nobody claims, because nothing
       records them at the time and a logbook written in April is not
       a logbook. One line per trip, costed at the IRD kilometre rates.

       The tiers: the first 14,000 km in a year are at Tier 1, the rest
       at Tier 2. Strictly that 14,000 counts the vehicle's TOTAL travel,
       business and private, so a car also driven privately crosses into
       Tier 2 sooner than this shows. The panel only ever sees business
       trips, so it says so rather than pretending otherwise. */
    KM_RATES: { petrol: { tier1: 1.20, tier2: 0.37 }, diesel: { tier1: 1.30, tier2: 0.38 } },
    KM_TIER1_LIMIT: 14000,

    listTrips(fromISO, toISO) {
      return trips
        .filter(t => (!fromISO || t.date >= fromISO) && (!toISO || t.date <= toISO))
        .slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    },

    saveTrip(fields, byOwner) {
      const km = Number(fields.km);
      if (!isFinite(km) || km <= 0) return { error: 'Enter the distance in kilometres.' };
      if (km > 2000) return { error: 'That looks like a typo — enter one trip at a time.' };
      const date = String(fields.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Pick a date.' };
      const purpose = String(fields.purpose || '').trim().slice(0, 120);
      if (!purpose) return { error: 'Say where you went and why — a logbook without that is not a logbook.' };
      const fuel = fields.fuel === 'diesel' ? 'diesel' : 'petrol';

      const existing = fields.id ? trips.find(t => t.id === fields.id) : null;
      const t = existing || { id: 'T-' + Date.now().toString(36) };
      Object.assign(t, { date, km, purpose, fuel, jobId: fields.jobId || '', by: byOwner });
      if (!existing) trips.push(t);
      trips.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      queueSave('trip', t.id, t);
      return { trip: t };
    },

    deleteTrip(id) { trips = trips.filter(t => t.id !== id); removeRecord('trip', id); return { ok: true }; },

    /* Costs a year's trips in date order, so the tier change lands on
       the trip that actually crossed it rather than being averaged. */
    vehicleClaim(fromISO, toISO) {
      const list = this.listTrips(fromISO, toISO)
        .slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
      let run = 0, claim = 0, tier2Km = 0;
      const rows = list.map(t => {
        const rates = this.KM_RATES[t.fuel] || this.KM_RATES.petrol;
        const atTier1 = Math.max(0, Math.min(t.km, this.KM_TIER1_LIMIT - run));
        const atTier2 = t.km - atTier1;
        const amount = atTier1 * rates.tier1 + atTier2 * rates.tier2;
        run += t.km; claim += amount; tier2Km += atTier2;
        return Object.assign({}, t, { amount, atTier1, atTier2 });
      });
      return { rows: rows.reverse(), km: run, claim, tier2Km,
        crossed: run > this.KM_TIER1_LIMIT };
    },

    /* ---------- your own hours -------------------------------------------
       The Money screen has always said profit is "before your own
       time". This is what turns that caveat into a number: hours in,
       and what the business actually paid you per hour for them. */
    listHours(fromISO, toISO) {
      return hoursLog
        .filter(h => (!fromISO || h.date >= fromISO) && (!toISO || h.date <= toISO))
        .slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    },

    saveHours(fields, byOwner) {
      const hours = Number(fields.hours);
      if (!isFinite(hours) || hours <= 0) return { error: 'Enter how many hours.' };
      if (hours > 24) return { error: 'More than 24 hours in a day — split it across dates.' };
      const date = String(fields.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Pick a date.' };
      const what = String(fields.what || '').trim().slice(0, 120);
      if (!what) return { error: 'Say what the time went on.' };

      const existing = fields.id ? hoursLog.find(h => h.id === fields.id) : null;
      const h = existing || { id: 'H-' + Date.now().toString(36) };
      Object.assign(h, { date, hours, what, jobId: fields.jobId || '',
        owner: fields.owner || byOwner, by: byOwner });
      if (!existing) hoursLog.push(h);
      hoursLog.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      queueSave('hours', h.id, h);
      return { entry: h };
    },

    deleteHours(id) { hoursLog = hoursLog.filter(h => h.id !== id); removeRecord('hours', id); return { ok: true }; },

    /* ---------- assets ----------------------------------------------------
       Under $1,000 is written off the year you buy it. Over $1,000 is
       depreciated, so only this year's slice reduces profit. Declining
       balance, which is the common default — the accountant sets the
       real rate per asset type. */
    listAssets() { return assets.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))); },

    saveAsset(fields, byOwner) {
      const cost = Number(fields.cost);
      if (!isFinite(cost) || cost <= 0) return { error: 'Enter what it cost.' };
      const date = String(fields.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Pick the date you bought it.' };
      const what = String(fields.what || '').trim().slice(0, 120);
      if (!what) return { error: 'Say what it is.' };
      let rate = fields.rate === undefined || fields.rate === '' ? 0.2 : Number(fields.rate);
      if (!isFinite(rate) || rate < 0 || rate > 1) return { error: 'Depreciation rate has to be between 0% and 100%.' };

      const existing = fields.id ? assets.find(a => a.id === fields.id) : null;
      const a = existing || { id: 'A-' + Date.now().toString(36) };
      Object.assign(a, { date, what, cost, rate,
        supplier: String(fields.supplier || '').trim().slice(0, 80),
        share: fields.share === undefined || fields.share === '' ? 1 : Number(fields.share),
        by: byOwner });
      if (!existing) assets.push(a);
      assets.sort((a2, b2) => String(b2.date).localeCompare(String(a2.date)));
      queueSave('asset', a.id, a);
      return { asset: a };
    },

    deleteAsset(id) { assets = assets.filter(a => a.id !== id); removeRecord('asset', id); return { ok: true }; },

    /* This year's depreciation on everything held, plus what is left to
       write off in later years. An asset under $1,000 is not here — it
       belongs in Expenses as "Equipment under $1,000". */
    depreciation(fromISO, toISO) {
      const yearEnd = new Date(toISO);
      const rows = assets.filter(a => a.cost >= 1000 && a.date <= toISO).map(a => {
        const bought = new Date(a.date);
        /* Whole years held before this one, so the opening book value
           is right for anything bought in an earlier year. */
        const yearsBefore = Math.max(0, Math.floor(
          (new Date(fromISO) - bought) / (365.25 * 864e5)));
        const opening = a.cost * Math.pow(1 - a.rate, yearsBefore);
        /* Part-year in the year of purchase, by month. */
        const monthsHeld = a.date >= fromISO
          ? Math.max(1, 12 - bought.getMonth() + (yearEnd.getMonth() < bought.getMonth() ? 0 : 0))
          : 12;
        const thisYear = opening * a.rate * (Math.min(12, monthsHeld) / 12) * (a.share || 1);
        return Object.assign({}, a, { opening, thisYear, closing: opening - thisYear });
      });
      return { rows, total: rows.reduce((t, r) => t + r.thisYear, 0) };
    },

    /* ---------- the GST threshold -------------------------------------
       You must register for GST once turnover passes $60,000 in any
       twelve months, or once you expect it to. Turnover is the WHOLE
       job price the customer pays — not what the partnership keeps
       after paying contractors. That distinction is the trap: on a job
       where $500 of a $600 price goes straight to a contractor, the
       threshold counts $600. So the panel has to watch the figure
       nobody looks at, and say something well before it matters,
       because registering is a decision with a lead time on it.

       Dated by the job's move date — when the work was done. */
    GST_THRESHOLD: 60000,

    turnoverIn(fromISO, toISO) {
      const inPeriod = d => d && d >= fromISO && d <= toISO;
      let gross = 0;
      jobs.filter(j => j.status === 'active' && inPeriod(j.cust.moveDate)).forEach(j => {
        const cost = jobCost(j);
        if (cost) gross += customerPrice(cost, j);
      });
      /* A cancelled job supplied nothing, but a deposit you kept is
         still a taxable supply, so it counts the same way it does in
         the P&L. */
      jobs.filter(j => j.status === 'cancelled' && inPeriod(j.cust.moveDate))
        .forEach(j => { gross += retained(j); });
      gross -= creditsIn(fromISO, toISO);
      return Math.round(Math.max(0, gross) * 100) / 100;
    },

    /* The twelve months ending today, the twelve months of this tax
       year so far, and what the recent rate would add up to over a
       year if it held. The projection is the part IRD cares about
       second — "or you expect to" — and the part that gives warning,
       so it is offered as an estimate and labelled as one. */
    gstThreshold(asOfISO) {
      const limit = this.GST_THRESHOLD;
      const asOf = asOfISO || isoDate(new Date());
      const back = months => {
        const d = new Date(asOf + 'T00:00:00');
        d.setMonth(d.getMonth() - months);
        d.setDate(d.getDate() + 1);
        return isoDate(d);
      };

      const rolling = this.turnoverIn(back(12), asOf);

      /* The last three months, annualised. Three is long enough to
         ride over one quiet fortnight and short enough that it still
         reflects what is happening now. */
      const recent = this.turnoverIn(back(3), asOf);
      const projected = Math.round(recent * 4 * 100) / 100;

      /* Month by month, oldest first, so the trend is visible rather
         than inferred from one number.

         The rows tile the rolling window exactly rather than being
         twelve tidy calendar months, so they add up to the figure
         above them. A window that starts mid-month therefore has a
         part-month at each end, and says so — a table whose total
         disagrees with the headline is worse than one with thirteen
         rows in it. */
      const monthly = [];
      let cursor = back(12);
      while (cursor <= asOf) {
        const d = new Date(cursor + 'T00:00:00');
        const monthEnd = isoDate(new Date(d.getFullYear(), d.getMonth() + 1, 0));
        const endISO = monthEnd > asOf ? asOf : monthEnd;
        monthly.push({
          month: cursor.slice(0, 7),
          label: d.toLocaleDateString('en-NZ', { month: 'short', year: '2-digit' }),
          partial: cursor.slice(8) !== '01' || endISO !== monthEnd,
          from: cursor, to: endISO,
          amount: this.turnoverIn(cursor, endISO)
        });
        cursor = isoDate(new Date(d.getFullYear(), d.getMonth() + 1, 1));
      }

      /* The bar measures what has actually happened, so it agrees with
         the headroom figure beside it. The projection decides how
         loudly to say it, but it does not move the bar — a bar that
         ran ahead of the turnover it claims to show would be the same
         kind of lie the rest of this panel exists to stop. */
      const pct = Math.round((rolling / limit) * 100);
      const worst = Math.max(rolling, projected);
      const level = rolling >= limit ? 'over'
        : worst >= limit ? 'projected'
        : pct >= 80 ? 'close'
        : pct >= 50 ? 'watch' : 'ok';

      return {
        limit, rolling, recent, projected, monthly,
        from: back(12), to: asOf,
        headroom: Math.round((limit - rolling) * 100) / 100,
        pct: Math.min(100, pct),
        level,
        registered: !!business.gstRegistered
      };
    },

    /* ---------- profit and loss ----------------------------------------
       Income is the job work done in the period, GST stripped out.
       Contractor cost comes off the jobs. Everything else comes from
       the expense records above. The result is what the partnership
       actually made, which is the number that splits 50/50. */
    profitAndLoss(fromISO, toISO) {
      const inPeriod = d => d && d >= fromISO && d <= toISO;
      let grossIncome = 0, contractorCost = 0, jobCount = 0, ourLabour = 0;

      jobs.filter(j => j.status === 'active' && inPeriod(j.cust.moveDate)).forEach(j => {
        const cost = jobCost(j);
        if (!cost) return;
        grossIncome += customerPrice(cost, j);
        /* The customer still pays the whole price, so income does not
           change. What changes is that the hours the partners worked
           themselves are not deducted as though they had been paid to
           somebody else. */
        const split = jobSplit(j);
        contractorCost += cost - split.labour;
        ourLabour += split.labour;
        jobCount++;
      });

      /* Cancelled jobs, on their own two lines. The job did not happen,
         so its price is not income — but the part of the deposit you
         kept is, and the fee a contractor charged for standing down
         late is a cost. Shown separately because a cancellation that
         nets out negative is worth seeing rather than burying in the
         ordinary job figures. */
      let keptOnCancelled = 0, standDownFees = 0, cancelledJobs = 0;
      jobs.filter(j => j.status === 'cancelled' && inPeriod(j.cust.moveDate)).forEach(j => {
        const kept = retained(j), owed = cancelledCost(j);
        if (!kept && !owed) return;
        keptOnCancelled += kept;
        standDownFees += owed;
        cancelledJobs++;
      });
      grossIncome += keptOnCancelled;
      contractorCost += standDownFees;

      /* Money refunded for work that shrank or never happened is not
         income. Returning an overpayment is not deducted, because it
         was never counted as income in the first place. */
      const credited = creditsIn(fromISO, toISO);
      grossIncome -= credited;

      /* GST is never income and never a cost — it passes through. */
      const income = grossIncome - gstWithin(grossIncome);
      const contractors = contractorCost - gstWithin(claimableCostIn(fromISO, toISO));

      const byCategory = {};
      let expenseTotal = 0, gstOnExpenses = 0;
      this.listExpenses(fromISO, toISO).forEach(x => {
        const v = this.expenseValue(x);
        const row = byCategory[x.category] || (byCategory[x.category] =
          { key: x.category, label: EXPENSE_CATEGORIES[x.category].label, gross: 0, deductible: 0, count: 0 });
        row.gross += v.gross; row.deductible += v.deductible; row.count++;
        expenseTotal += v.deductible;
        gstOnExpenses += v.gstClaim;
      });

      /* The vehicle log and the depreciation schedule are deductions
         too, so they belong in the P&L rather than sitting in their own
         screens looking like trivia. Shown as their own lines because
         they are worked out differently from a receipt. */
      const veh = this.vehicleClaim(fromISO, toISO);
      const dep = this.depreciation(fromISO, toISO);
      const rows = Object.values(byCategory).sort((a, b) => b.deductible - a.deductible);
      if (veh.claim) rows.push({ key: 'km', label: 'Vehicle, kilometre rate',
        gross: veh.claim, deductible: veh.claim, count: veh.rows.length, derived: true });
      if (dep.total) rows.push({ key: 'depreciation', label: 'Depreciation',
        gross: dep.total, deductible: dep.total, count: dep.rows.length, derived: true });

      const deductions = expenseTotal + veh.claim + dep.total;
      const net = income - contractors - deductions;
      return {
        from: fromISO, to: toISO, jobCount, credited,
        grossIncome, income, contractorCost, contractors,
        /* Already inside income, and already kept out of the
           contractor line. Reported on its own so the Money tab can
           show where it went. */
        ourLabour,
        cancelled: { kept: keptOnCancelled, fees: standDownFees, jobs: cancelledJobs },
        expenses: rows, expenseTotal: deductions, receiptsTotal: expenseTotal,
        vehicle: veh, depreciation: dep,
        gstOnExpenses, net
      };
    },

    /* Each partner's half. A partnership is not taxed itself: it files
       a return, and each partner declares their share on their own
       personal return. So this, not the net profit, is the number Dan
       and Rocky each need. */
    partnerShares(net) {
      const share = net / OWNERS.length;
      return OWNERS.map(o => ({ owner: o, share }));
    },

    /* Tax on one partner's share, at the NZ individual rates. This is
       the partnership income alone — a partner with a job or other
       income pays at their top rate on top of that, so this is a floor,
       not a bill. ACC levies are extra again. */
    TAX_BANDS: [
      { upTo: 15600, rate: 0.105 },
      { upTo: 53500, rate: 0.175 },
      { upTo: 78100, rate: 0.30 },
      { upTo: 180000, rate: 0.33 },
      { upTo: Infinity, rate: 0.39 }
    ],
    taxOn(amount) {
      if (!(amount > 0)) return { tax: 0, bands: [], effective: 0, provisional: false };
      let left = amount, last = 0, tax = 0;
      const bands = [];
      for (const b of this.TAX_BANDS) {
        const slice = Math.min(left, b.upTo - last);
        if (slice > 0) {
          const t = slice * b.rate;
          bands.push({ from: last, to: b.upTo, rate: b.rate, amount: slice, tax: t });
          tax += t; left -= slice;
        }
        last = b.upTo;
        if (left <= 0) break;
      }
      return { tax, bands, effective: tax / amount,
        /* Residual income tax over $5,000 puts you into provisional
           tax for the following year — three instalments instead of
           one bill, which is a cash-flow change worth seeing coming. */
        provisional: tax > 5000 };
    },

    /* ---------- GST position -----------------------------------------
       A working figure for a return, not a return. It is built on the
       job date, which is when the service is supplied — the invoice
       basis would use payment dates instead, so the accountant has to
       say which one applies before this goes anywhere near myIR.

       Output GST is what you collected: 3/23 of every gross customer
       price in the period. Input GST is what you can claim back: 3/23
       of what GST-registered contractors charged you. A contractor who
       is not registered charges no GST, so none of their fee is
       claimable — which is why their status is a field and not an
       assumption. */
    gstPosition(fromISO, toISO) {
      if (!business.gstRegistered) return { registered: false };
      const inPeriod = d => d && d >= fromISO && d <= toISO;

      let supplies = 0, outputGst = 0, purchases = 0, inputGst = 0;
      let noGstCost = 0, unknown = 0;
      const rows = [];

      /* A cancellation fee you keep is a taxable supply like any other,
         so a cancelled job belongs in the return at what you kept —
         not at the price of the job that never ran, and not left out. */
      jobs.filter(j => j.status === 'cancelled' && inPeriod(j.cust.moveDate)).forEach(j => {
        const kept = retained(j);
        if (!kept) return;
        supplies += kept;
        outputGst += gstWithin(kept);
      });

      jobs.filter(j => j.status === 'active' && inPeriod(j.cust.moveDate)).forEach(j => {
        const cost = jobCost(j);
        if (!cost) return;
        const gross = customerPrice(cost, j);
        supplies += gross;
        outputGst += gstWithin(gross);

        /* Split this job's cost by whether the contractor behind each
           section can actually issue a GST invoice. */
        let claimable = 0, notClaimable = 0, unsure = 0;
        Object.values(j.sections).forEach(s => {
          const c = s.contractorId ? getContractor(s.contractorId) : null;
          /* Our own hours are not a purchase at all, so they are left
             out of every column here — there is no invoice behind them
             to claim against. The hire and mileage in the same section
             still count. */
          const secCost = sectionSplit(s).pass;
          if (!secCost) return;
          if (!c) unsure += secCost;                 // a standalone one-off
          else if (c.gstRegistered) claimable += secCost;
          else notClaimable += secCost;
        });
        purchases += claimable;
        inputGst += gstWithin(claimable);
        noGstCost += notClaimable;
        unknown += unsure;

        rows.push({ id: j.id, name: j.cust.name, date: j.cust.moveDate,
          gross, outputGst: gstWithin(gross), claimable, inputGst: gstWithin(claimable) });
      });

      /* Credit notes issued in this period reduce what was supplied,
         and with it the GST collected on it. */
      const credited = creditsIn(fromISO, toISO);
      supplies -= credited;
      outputGst -= gstWithin(credited);

      return { registered: true, from: fromISO, to: toISO,
        supplies, outputGst, purchases, inputGst, credited,
        net: outputGst - inputGst,
        noGstCost, unknown,
        rows: rows.sort((a, b) => String(a.date).localeCompare(String(b.date))) };
    },

    /* The two-monthly periods most small NZ businesses file on, newest
       first, back as far as there are jobs. */
    gstPeriods(count = 6) {
      const out = [], now = new Date(), nowIso = isoDate(now);
      /* Two-monthly periods ending on the last day of an even month
         (Feb, Apr, … Dec). The list opens on the period TODAY sits in,
         not the last one that closed: most of the time you are looking
         at what is building up, and a card that opens empty because
         the current period was skipped just looks broken. */
      let endMonth = now.getMonth();
      if (endMonth % 2 === 0) endMonth += 1;
      let y = now.getFullYear();
      if (endMonth > 11) { endMonth -= 12; y += 1; }
      for (let i = 0; i < count; i++) {
        const end = new Date(y, endMonth + 1, 0);
        const start = new Date(y, endMonth - 1, 1);
        const open = isoDate(end) >= nowIso;
        out.push({ from: isoDate(start), to: isoDate(end), open,
          label: start.toLocaleDateString('en-NZ', { month: 'short' }) + '–' +
                 end.toLocaleDateString('en-NZ', { month: 'short', year: 'numeric' }) +
                 (open ? ' (still open)' : '') });
        endMonth -= 2;
        if (endMonth < 0) { endMonth += 12; y -= 1; }
      }
      return out;
    },

    earnings(forOwner, mineOnly = false) {
      const mine = j => !mineOnly || j.owner === forOwner;
      const months = {};
      const row = k => (months[k] = months[k] || {
        key: k, sold: 0, cost: 0, margin: 0, jobs: 0, received: 0, lost: 0, lostJobs: 0,
        cancelledJobs: 0, labour: 0
      });
      const monthOf = iso => String(iso || '').slice(0, 7);

      jobs.filter(mine).forEach(j => {
        const cost = jobCost(j);
        if (!cost) return;
        if (j.status === 'active' && j.cust.moveDate) {
          const r = row(monthOf(j.cust.moveDate));
          const price = customerPrice(cost, j);
          /* Our own hours are not a cost, so they stay on the kept
             side here exactly as they do in the P&L — otherwise this
             table and that one would disagree about the same month. */
          const ours = jobSplit(j).labour;
          r.sold += price; r.cost += cost - ours; r.margin += price - (cost - ours);
          r.labour += ours; r.jobs++;
        }
        if (j.status === 'lost' && j.cust.moveDate) {
          const r = row(monthOf(j.cust.moveDate));
          r.lost += customerPrice(cost, j); r.lostJobs++;
        }
        /* A cancelled job counts for what you kept and what you owe,
           so this table adds up to the same thing the P&L does. */
        if (j.status === 'cancelled' && j.cust.moveDate) {
          const kept = retained(j), owed = cancelledCost(j);
          if (kept || owed) {
            const r = row(monthOf(j.cust.moveDate));
            r.sold += kept; r.cost += owed; r.margin += kept - owed;
            r.cancelledJobs = (r.cancelledJobs || 0) + 1;
          }
        }
        (j.payments || []).forEach(pm => { row(monthOf(pm.on)).received += Number(pm.amount || 0); });
      });

      const list = Object.values(months).sort((a, b) => b.key.localeCompare(a.key));
      const totals = list.reduce((t, m) => ({
        sold: t.sold + m.sold, cost: t.cost + m.cost, margin: t.margin + m.margin,
        jobs: t.jobs + m.jobs, received: t.received + m.received,
        lost: t.lost + m.lost, lostJobs: t.lostJobs + m.lostJobs,
        cancelledJobs: t.cancelledJobs + m.cancelledJobs, labour: t.labour + m.labour
      }), { sold: 0, cost: 0, margin: 0, jobs: 0, received: 0, lost: 0, lostJobs: 0,
            cancelledJobs: 0, labour: 0 });

      // Everything invoiced and not yet paid, whatever month it sits in.
      const owing = jobs.filter(j => mine(j) && j.status === 'active' && jobCost(j))
        .map(j => ({ job: j, owing: owingOn(j) }))
        .filter(x => x.owing > 0 && liveDocs(x.job.id).some(d => d.type === 'invoice'))
        .sort((a, b) => String(a.job.cust.moveDate).localeCompare(String(b.job.cust.moveDate)));

      return { months: list, totals, owing,
        owed: owing.reduce((t, x) => t + x.owing, 0),
        marginRate: totals.sold ? totals.margin / totals.sold : MARGIN };
    },

    /* ---- the day before -------------------------------------------
       Everything happening tomorrow, with the message already written
       for the customer and for each crew. */
    tomorrow(forOwner, mineOnly = false) {
      const iso = isoDate(addDays(startOfDay(new Date()), 1));
      const mine = j => !mineOnly || j.owner === forOwner;
      return jobs.filter(j => j.status === 'active' && mine(j) && j.cust.moveDate === iso)
        .map(j => ({
          job: j,
          crews: livePos(j).map(p => ({
            no: p.no, key: p.key, service: SERVICES[p.key], status: p.status,
            name: getContractor(p.contractorId)?.name || 'Contractor removed',
            phone: getContractor(p.contractorId)?.phone || '',
            confirmed: p.status === 'accepted' || p.status === 'done'
          })),
          unconfirmed: livePos(j).filter(p => p.status !== 'accepted' && p.status !== 'done').length,
          owing: owingOn(j)
        }));
    },

    /* ---- the whole lot, as one file -------------------------------
       The panel's data lives with the Netlify site and nowhere else.
       One wrong setting and there is no copy anywhere, so there needs
       to be a way to take one. */
    backup() {
      /* Version 4 adds agencies and properties. Version 2 added the
         money records and the logins; version 3 added `movements` — which restore() had always known how to put
         back and backup() had never written, so every drawing, float
         and reimbursement went missing from a file that reported
         itself complete. An older file restores fine; the newer
         collections simply come back empty, which is what they were
         when it was taken.

         Code hashes travel with the users, so restoring a backup
         restores everybody's sign-in too. They are hashes, not codes,
         but the file is still worth treating as sensitive. */
      return {
        format: 'flatout-panel-backup',
        version: 4,
        takenAt: new Date().toISOString(),
        counts: { jobs: jobs.length, customers: customers.length,
          contractors: contractors.length, documents: documents.length,
          expenses: expenses.length, trips: trips.length,
          assets: assets.length, hours: hoursLog.length,
          movements: movements.length, agencies: agencies.length,
          properties: properties.length, clients: clients.length,
          users: users.length },
        jobs, customers, contractors, documents, acceptances,
        portals: portalGates, templates, alerts,
        expenses, trips, assets, hours: hoursLog, movements,
        agencies, properties, clients, users,
        settings: alertSettings, business
      };
    },

    /* ---- the nightly snapshots ------------------------------------
       Taken by a scheduled function, not by anybody remembering. The
       panel only reads them; it never writes one. */
    async listSnapshots() {
      const res = await fetch(API + '?action=snapshots');
      if (signedOut(res)) return { snapshots: [], latest: null };
      if (!res.ok) return { error: 'Could not read the snapshots.', snapshots: [], latest: null };
      return res.json();
    },

    async getSnapshot(at) {
      const res = await fetch(API + '?action=snapshot&at=' + encodeURIComponent(at));
      if (signedOut(res)) return { error: 'Signed out.' };
      if (!res.ok) return { error: (await res.json().catch(() => ({}))).error
        || 'That snapshot could not be read.' };
      return res.json();
    },

    /* Put a backup back. Everything currently stored is replaced, so
       the UI asks properly before calling this. */
    async restore(data, byOwner) {
      if (!data || data.format !== 'flatout-panel-backup') {
        return { error: "That is not a FlatOut backup file." };
      }
      const put = (kind, id, value) => queueSave(kind, id, value);
      (data.contractors || []).forEach(c => put('contractor', c.id, c));
      (data.customers || []).forEach(c => put('customer', c.id, c));
      (data.jobs || []).forEach(j => put('job', j.id, j));
      (data.documents || []).forEach(d => put('document', d.id, d));
      (data.acceptances || []).forEach(a => put('acceptance', a.jobId, a));
      (data.portals || []).forEach(g => put('portal', g.jobId, g));
      (data.templates || []).forEach(t => put('template', t.id, t));
      (data.expenses || []).forEach(x => put('expense', x.id, x));
      (data.trips || []).forEach(x => put('trip', x.id, x));
      (data.assets || []).forEach(x => put('asset', x.id, x));
      (data.hours || []).forEach(x => put('hours', x.id, x));
      (data.movements || []).forEach(x => put('movement', x.id, x));
      (data.agencies || []).forEach(x => put('agency', x.id, x));
      (data.properties || []).forEach(x => put('property', x.id, x));
      (data.clients || []).forEach(x => put('client', x.id, x));
      (data.users || []).forEach(x => put('user', x.id, x));
      if (data.settings) put('settings', '', data.settings);
      if (data.business) put('business', '', data.business);

      contractors = data.contractors || [];
      customers = (data.customers || []).sort((a, b) => a.name.localeCompare(b.name));
      jobs = (data.jobs || []).map(migrateJob).sort((a, b) => String(b.id).localeCompare(String(a.id)));
      documents = data.documents || [];
      acceptances = data.acceptances || [];
      portalGates = data.portals || [];
      /* The money records used to keep whatever was already loaded
         when the file did not carry them, while jobs and customers
         were replaced outright. So a restore replaced half the panel
         and merged the other half, leaving expenses and drawings from
         the discarded state attached to the restored books — and
         saying nothing about it. Every record collection is now
         replaced, and the ones the file did not carry are named in
         what comes back so the screen can say so.

         Templates are the exception: they are seeded settings rather
         than business records, so a file without them keeps the ones
         already there rather than leaving the panel with no messages
         to send. */
      const RECORDS = { expenses: 'expenses', trips: 'trips', assets: 'assets',
        hours: 'hours', movements: 'movements', agencies: 'agencies',
        properties: 'properties', clients: 'clients' };
      const missing = Object.keys(RECORDS).filter(k => !Array.isArray(data[k]));
      templates = data.templates || templates;
      expenses = data.expenses || [];
      trips = data.trips || []; assets = data.assets || []; hoursLog = data.hours || [];
      movements = data.movements || [];
      agencies = data.agencies || []; properties = data.properties || [];
      clients = data.clients || [];
      if (data.settings) alertSettings = data.settings;
      if (data.business) business = Object.assign({}, BUSINESS_DEFAULTS, data.business);
      return { restored: data.counts || {}, by: byOwner, missing,
        version: data.version || 1 };
    },

    /* ---- export --------------------------------------------------
       A spreadsheet is for reading and for your records. It flattens,
       so a job's individual line items become one summary column: good
       for an accountant, not a file you could restore from. */
    exportJobsCsv() {
      const head = ['Job', 'Status', 'Stage', 'Customer', 'Customer ID', 'Contact by',
        'Phone', 'Email',
        'Address', 'Move-out date', 'People', 'Owner', 'Prepared by', 'Services',
        'Contractors', 'Contractor cost', 'Customer price', 'Payment', 'Amount', 'Due',
        'Job orders', 'Reference', 'Notes'];
      const rows = jobs.map(j => {
        const cost = jobCost(j), price = customerPrice(cost, j), t = paymentTerms(j);
        return [
          j.id, JOB_STATUS[j.status] || 'Active', STAGES[j.stage] || '',
          j.cust.name, j.custId || '', j.cust.contact, j.cust.phone, j.cust.email || '',
          j.cust.address, j.cust.moveDate,
          j.cust.people, j.owner, j.preparedBy,
          Object.keys(j.sections).map(k => SERVICES[k]).join('; '),
          Object.values(j.sections).map(sec => getContractor(sec.contractorId)?.name || '').filter(Boolean).join('; '),
          cost.toFixed(2), price.toFixed(2), t.kind, t.amount.toFixed(2), isoDate(t.due),
          j.pos.map(p => `${p.no} ${getContractor(p.contractorId)?.name || ''} (${p.status})`).join('; '),
          j.cust.ref || '', j.notes.map(n => n.text).join(' | ')
        ];
      });
      return toCsv([head, ...rows]);
    },

    exportCustomersCsv() {
      const head = ['Customer', 'ID', 'Contact by', 'Phone', 'Email', 'Jobs',
        'First job', 'Last job', 'Total billed', 'Notes'];
      const rows = this.listCustomers().map(c => {
        const mine = customerJobs(c.id).filter(j => j.status !== 'cancelled');
        const dates = mine.map(j => j.cust.moveDate).filter(Boolean).sort();
        const billed = mine.reduce((t, j) => t + customerPrice(jobCost(j)), 0);
        return [c.name, c.id, c.contact, c.phone, c.email, mine.length,
          dates[0] || '', dates[dates.length - 1] || '', billed.toFixed(2), c.notes];
      });
      return toCsv([head, ...rows]);
    },

    exportContractorsCsv() {
      const head = ['Contractor', 'Contact', 'Phone', 'Job order email', 'Payment terms',
        'Insurance expiry', 'Services', 'Strikes', 'Item', 'Service', 'Per', 'Pricing', 'Rate'];
      const rows = [];
      contractors.forEach(c => {
        const base = [c.name, c.contact, c.phone, c.email, c.terms, c.insurance,
          c.services.map(k => SERVICES[k]).join('; '), `${c.strikes} of 3`];
        if (!c.items.length) { rows.push([...base, '(no rate card yet)', '', '', '', '']); return; }
        c.items.forEach(i => rows.push([...base, i.name, SERVICES[i.section], i.unit,
          i.type === 'hourly' ? 'Hourly' : 'Fixed', Number(i.rate).toFixed(2)]));
      });
      return toCsv([head, ...rows]);
    },

    /* ---- payments ------------------------------------------------
       Display only. Zoho does the invoicing; you tick the stage over
       here when you see the money land. */
    getPayments() {
      const now = startOfDay(new Date());
      // From the estimate going out until the job is signed off. Paid
      // is stage 5 and everything after it; before that the money is
      // still owed, and overdue once the due date has gone by.
      return jobs.filter(j => j.stage >= 2 && j.stage < 7 && j.status === 'active' && j.cust.moveDate).map(j => {
        const t = paymentTerms(j);
        const paid = j.stage >= 5;
        return { job: j, terms: t, paid, overdue: !paid && startOfDay(t.due) < now };
      });
    }
  };

  /* The next PO number, counting every order that already exists
     ANYWHERE, including ones built moments ago in the same loop.
     The earlier version read job.pos while that array was still being
     replaced, so every order in a job came out with the same number and
     accepting one would act on another. `extra` is how freshly-made
     orders get counted before they have been stored. */
  /* =================================================================
     Parsing a row pasted from Google Sheets
     =================================================================
     Copying a row out of Sheets gives tab-separated text. The two tabs
     have different columns, so which one it is comes from the toggle
     rather than from guessing. Whatever this works out is shown in the
     form for checking before anything is saved — a misread column
     should never quietly become a wrong job.

     Tenant tab:
       A Timestamp  B Email  C Full name  D Phone  E Student?
       F Move-out date  G Current location  H Moving to  I Move is for
       J Services  K Bedrooms  L Amount of stuff  M Special requirements
       N How heard  O Best contact  P Consent  Q Reference
       R Terms version  S Consented at

     Landlord tab:
       A Timestamp  B Email  C Name/company  D Email  E Phone  F Role
       G Property address  H Tenancy end  I Required completion
       J Access method  K Services  L Property size  M Condition
       N Special requirements  O Preferred contact  P Consent
       Q Reference  R Terms version  S Consented at
     ================================================================= */
  function parseSheetRow(text, kind) {
    const raw = String(text || '').replace(/\r/g, '').trim();
    if (!raw) return { error: 'Nothing pasted.' };
    // One row. If several were copied, take the first non-empty one.
    const line = raw.split('\n').find(l => l.trim()) || '';
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 6) {
      return { error: 'That does not look like a row from the sheet. Select the whole row in Sheets and copy it.' };
    }
    const at = i => cols[i] || '';
    const warnings = [];

    const out = { services: [], warnings };
    if (kind === 'landlord') {
      out.name = at(2);
      out.phone = pickPhone(at(4), at(3), at(1));
      out.email = pickEmail(at(3), at(1), at(4));
      out.contact = /phone/i.test(at(14)) ? 'Text' : 'Email';
      out.address = at(6);
      out.moveDate = parseAnyDate(at(8) || at(7), warnings);
      out.people = 0;
      out.services = mapServices(at(10));
      out.special = [at(5) && `Role: ${at(5)}`, at(11) && `Size: ${at(11)}`,
        at(12) && `Condition: ${at(12)}`, at(9) && `Access: ${at(9)}`, at(13)]
        .filter(Boolean).join('. ');
      out.ref = at(16);
    } else {
      out.name = at(2);
      out.phone = pickPhone(at(3), at(1));
      out.email = pickEmail(at(1), at(3));
      out.contact = /email/i.test(at(14)) ? 'Email' : 'Text';
      out.address = at(6);
      out.moveDate = parseAnyDate(at(5), warnings);
      out.people = bedroomsToPeople(at(10));
      out.services = mapServices(at(9));
      out.special = [at(10) && `${at(10)}`, at(11) && `${at(11)}`, at(12)]
        .filter(Boolean).join('. ');
      out.ref = at(16);
    }

    if (!out.name) warnings.push('No customer name found in the row.');
    if (!out.phone && !out.email) warnings.push('No phone number or email found — add one below, or the job can\'t be matched to a customer.');
    if (out.contact === 'Email' && !out.email) warnings.push('They asked to be contacted by email but the row has no email address.');
    if (out.contact === 'Text' && !out.phone) warnings.push('They asked to be contacted by text but the row has no phone number.');
    if (!out.address) warnings.push('No address found in the row.');
    if (!out.services.length) warnings.push('No services recognised — tick them yourself below.');
    if (!out.moveDate) warnings.push('Could not read the move-out date — set it yourself below.');
    return out;
  }

  /* Services arrive as the form's own wording, e.g.
     "Cleaning (end-of-lease deep clean), Rubbish (junk removal & disposal)".
     Matching on the plain word is enough and survives the wording
     being reworded later. */
  function mapServices(text) {
    const t = String(text || '').toLowerCase();
    const found = [];
    if (/clean/.test(t)) found.push('cleaning');
    if (/rubbish|junk|disposal/.test(t)) found.push('rubbish');
    if (/moving|move|transport|furniture/.test(t)) found.push('moving');
    if (/storage|store/.test(t)) found.push('storage');
    return found;
  }

  function bedroomsToPeople(text) {
    const m = /(\d+)/.exec(String(text || ''));
    return m ? Number(m[1]) : 0;
  }

  /* Sheets can hand over a date in several shapes depending on the
     locale and whether the cell was formatted: 13/11/2026, 2026-11-13,
     "13 November 2026", or a bare serial number if the cell was never
     formatted as a date. NZ reads d/m/y, so 3/4/2026 is 3 April. */
  function parseAnyDate(value, warnings = []) {
    const v = String(value || '').trim();
    if (!v) return '';

    // Excel / Sheets serial number (days since 30 Dec 1899)
    if (/^\d{5}(\.\d+)?$/.test(v)) {
      const d = new Date(Date.UTC(1899, 11, 30) + Number(v) * 864e5);
      return isNaN(d) ? '' : isoDate(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
    // already ISO
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v);
    if (m) return isoDate(new Date(+m[1], +m[2] - 1, +m[3]));
    // d/m/y or d-m-y, read the NZ way
    m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(v);
    if (m) {
      let [, d, mo, y] = m.map(Number);
      if (y < 100) y += 2000;
      if (d > 12 && mo > 12) return '';
      if (mo > 12) { warnings.push(`Read "${v}" as day/month. Check the date below.`); [d, mo] = [mo, d]; }
      return isoDate(new Date(y, mo - 1, d));
    }
    // "13 November 2026" and similar
    const parsed = new Date(v);
    if (!isNaN(parsed)) return isoDate(new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
    return '';
  }

  /* Function declarations, not consts: everything below sits after the
     `return` that exports the API, and only function declarations are
     hoisted far enough to be callable from it. */
  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function fmtMoney(n) { return n.toLocaleString('en-NZ', { style: 'currency', currency: 'NZD' }); }
  function fmtDate(d) {
    return (typeof d === 'string' ? parseDate(d) : new Date(d))
      .toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' });
  }

  /* Quote every field. A customer's note containing a comma, a quote
     mark or a line break would otherwise split the row and shift every
     column after it. */
  function toCsv(rows) {
    return rows.map(r => r.map(v => {
      const str = String(v ?? '');
      return '"' + str.replace(/"/g, '""') + '"';
    }).join(',')).join('\r\n');
  }

  function nextPoNoFor(job, extra = []) {
    const all = jobs.flatMap(j => j.pos || []).concat(job.pos || [], extra);
    const max = all.reduce((m, p) => Math.max(m, Number(String(p.no).replace(/\D/g, '')) || 0), 0);
    return 'PO-' + String(max + 1).padStart(4, '0');
  }

  /* Downscale to at most 1600px on the long edge and re-encode as JPEG.
     A 4MB phone photo comes out around 200-400KB. */
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const max = 1600;
        let { width: w, height: h } = img;
        if (w > max || h > max) {
          const r = Math.min(max / w, max / h);
          w = Math.round(w * r); h = Math.round(h * r);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not an image')); };
      img.src = url;
    });
  }
})();
