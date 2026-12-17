"""Content rules, link integrity, and site consistency.

The rules come from CLAUDE.md and from what Dan has said: no new prices,
no guarantees, no turnaround claims, no invented reviews, no naming GECS
or Happy Helpers, sentence case, no exclamation marks, no asterisks, and
never implying the service is free.
"""
import re, pathlib, sys, json, urllib.request

ROOT = pathlib.Path('/home/claude/flatoutnz')
BASE = 'http://127.0.0.1:8790'
SKIP = {'panel', 'j', 'netlify', '.git', 'node_modules'}
PANEL = {'pm', 'rates', 'staff'}

fails, warns = [], []
def bad(n, d=''):  fails.append(n); print(f'  FAIL  {n}  {d}')
def warn(n, d=''): warns.append(n); print(f'  warn  {n}  {d}')

pages = {}
for f in sorted(ROOT.rglob('index.html')):
    rel_parts = f.relative_to(ROOT).parts
    if set(rel_parts) & SKIP or rel_parts[0] in PANEL:
        continue
    pages[f] = f.read_text()
print(f'{len(pages)} public pages\n')

def visible(html):
    """Text a visitor actually reads: no head, scripts, styles or JSON-LD."""
    s = re.sub(r'<head\b.*?</head>', '', html, flags=re.S | re.I)
    s = re.sub(r'<(script|style)\b.*?</\1>', '', s, flags=re.S | re.I)
    s = re.sub(r'<!--.*?-->', '', s, flags=re.S)
    s = re.sub(r'<[^>]+>', ' ', s)
    return re.sub(r'\s+', ' ', s)

print('--- banned claims in visible copy')
BANNED = [
    (r'\bfree to use\b',                        'says "free to use"'),
    (r'\b(service|it) is free\b',               'says the service is free'),
    (r'\b100% free\b|\bcompletely free\b',      'absolute free claim'),
    (r'bond back guarantee|guaranteed? your bond', 'bond guarantee'),
    (r'\bwe guarantee\b|\bguaranteed\b',        'guarantee'),
    (r'\bGECS\b|Happy Helpers',                 'names a hidden contractor'),
    (r'\b\d+(\.\d+)?\s*(star|stars)\b',         'star rating'),
    (r'\b\d+\+?\s*(reviews|testimonials)\b',    'review count'),
    (r'\b\d{2,}\+?\s*(happy\s+)?(customers|clients|flats|jobs)\s+(served|moved|done|completed)', 'job count'),
    (r'\bUCSA\b.{0,30}\b(partner|endorse|official)', 'UCSA endorsement'),
    (r'UniLodge',                               'UniLodge claim'),
]
for f, html in pages.items():
    v = visible(html)
    for pat, label in BANNED:
        for m in re.finditer(pat, v, re.I):
            ctx = v[max(0, m.start()-45):m.end()+35].strip()
            bad(f'{f.parent.name or "/"}: {label}', f'...{ctx}...')

print('\n--- style: exclamation marks and asterisks in visible copy')
for f, html in pages.items():
    v = visible(html)
    if '!' in v:
        bad(f'{f.parent.name or "/"}: exclamation mark', v[max(0, v.index("!")-50):v.index("!")+10])
    if re.search(r'(?<!\w)\*', v):
        m = re.search(r'(?<!\w)\*', v)
        bad(f'{f.parent.name or "/"}: asterisk', v[max(0, m.start()-40):m.start()+20])

print('\n--- prices: only EcoCentral figures may appear as money')
ALLOWED = {'458.69', '152.60', '18.40', '17.30', '4.00'}
for f, html in pages.items():
    v = visible(html)
    for m in re.finditer(r'\$\s?([\d,]+(?:\.\d{2})?)', v):
        val = m.group(1).replace(',', '')
        if val in ALLOWED or val in {'0', '0.00'}:
            continue
        ctx = v[max(0, m.start()-60):m.end()+40].strip()
        # calculator defaults rendered into static copy would be a problem;
        # money inside a worked example is flagged for a human look
        warn(f'{f.parent.name or "/"}: money in copy ${m.group(1)}', f'...{ctx[:90]}...')

print('\n--- turnaround and availability claims')
TURN = [r'(?:we|us|our|you will hear|get back to you|respond|reply|in touch)[^.]{0,60}same[- ]day',
        r'same[- ]day[^.]{0,40}(?:response|reply|service|quote|turnaround)',
        r'within \d+ ?(hours|hrs|minutes)', r'next day', r'\b24/7\b', r'instantly']
import subprocess
on_main = set(subprocess.run(['git', '-C', str(ROOT), 'ls-tree', '-r', '--name-only', 'origin/main'],
                             capture_output=True, text=True).stdout.split())
for f, html in pages.items():
    rel = str(f.relative_to(ROOT))
    v = visible(html)
    for pat in TURN:
        for m in re.finditer(pat, v, re.I):
            ctx = v[max(0, m.start()-50):m.end()+30].strip()
            (warn if rel in on_main else bad)(
                f'{f.parent.name or "/"}: turnaround claim' + (' (pre-existing)' if rel in on_main else ''),
                f'...{ctx[:85]}...')

print('\n--- sitemap matches the pages on disk')
sm = (ROOT / 'sitemap.xml').read_text()
listed = set(re.findall(r'<loc>https://flatoutnz\.co\.nz/([^<]*)</loc>', sm))
listed = {u.strip('/') for u in listed}
on_disk = {str(f.parent.relative_to(ROOT)).replace('.', '') for f in pages}
on_disk = {d for d in on_disk if d not in {'thanks', '404'}}
missing = on_disk - listed - {''}
extra = listed - on_disk - {''}
if missing: bad('pages missing from sitemap', ', '.join(sorted(missing)))
if extra:   bad('sitemap lists pages that do not exist', ', '.join(sorted(extra)))
for loc in re.findall(r'<loc>([^<]+)</loc>', sm):
    if not loc.startswith('https://flatoutnz.co.nz/'): bad('sitemap bad loc', loc)
    if not loc.endswith('/') and not loc.endswith('.html'): bad('sitemap loc without trailing slash', loc)

print('\n--- canonical URLs point at the page itself')
for f, html in pages.items():
    c = re.search(r'<link rel="canonical" href="([^"]+)"', html)
    if not c:
        bad(f'{f.parent.name or "/"}: no canonical'); continue
    want = 'https://flatoutnz.co.nz/' + (str(f.parent.relative_to(ROOT)).replace('.', '').strip('/') + '/' if f.parent != ROOT else '')
    want = want.replace('//', '/').replace('https:/', 'https://')
    if c.group(1).rstrip('/') + '/' != want:
        bad(f'{f.parent.name or "/"}: canonical mismatch', f'{c.group(1)} vs {want}')

print('\n--- every page reachable from the nav or footer')
linked = set()
for html in pages.values():
    for h in re.findall(r'href="(/[a-z0-9\-/]*/)"', html):
        linked.add(h.strip('/'))
orphans = {str(f.parent.relative_to(ROOT)) for f in pages} - linked - {'.', 'thanks'}
if orphans: warn('pages not linked from anywhere', ', '.join(sorted(orphans)))

print('\n--- robots.txt and redirects')
rb = (ROOT / 'robots.txt').read_text()
if 'Sitemap:' not in rb: bad('robots.txt has no Sitemap line')
if re.search(r'^Disallow: /$', rb, re.M): bad('robots.txt disallows everything')

print('\n--- the tools and their PDFs agree on the numbers')
def pdf_text(name):
    from pypdf import PdfReader
    return ' '.join((p.extract_text() or '') for p in PdfReader(str(ROOT / 'downloads' / name)).pages)

PAIRS = [
    # the PDF writes "m3" because Helvetica draws no superscript three
    ('how-much-stuff', 'flatout-what-things-take-up.pdf', r'data-m3="([\d.]+)"', r'([\d.]+)\s*m3\b'),
    ('tip-load-cost', 'flatout-what-rubbish-weighs.pdf', r'data-kg="(\d+)"', r'(\d+)\s*kg'),
]
for slug, pdf, page_pat, pdf_pat in PAIRS:
    page_nums = set(re.findall(page_pat, pages[ROOT / slug / 'index.html']))
    txt = pdf_text(pdf)
    pdf_nums = set(re.findall(pdf_pat, txt))
    norm = lambda v: f'{float(v):.2f}'
    pdf_norm = {norm(v) for v in pdf_nums}
    missing = {n for n in page_nums if norm(n) not in pdf_norm and float(n) != 0}
    if missing:
        bad(f'{slug}: numbers on the page missing from its PDF', ', '.join(sorted(missing)[:8]))
    else:
        print(f'  ok    {slug}: all {len(page_nums)} figures appear in {pdf}')

# the EcoDrop rates must be identical in both places
tipsrc = pages[ROOT / 'tip-load-cost' / 'index.html']
tippdf = pdf_text('flatout-what-rubbish-weighs.pdf')
for rate in ['458.69', '152.60', '18.40', '17.30']:
    if rate not in tipsrc: bad(f'tip page lost the {rate} rate')
    if rate not in tippdf: bad(f'tip PDF lost the {rate} rate')

print(f'\n  {len(fails)} failures, {len(warns)} warnings')
sys.exit(1 if fails else 0)
