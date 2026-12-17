"""Audit every generated PDF.

Checks structure, form fields, extractable text, and the thing that is
easy to get wrong and invisible in a field count: text running past the
page margins or off the bottom.
"""
import pathlib, re, sys
from pypdf import PdfReader

DIR = pathlib.Path('/home/claude/flatoutnz/downloads')
MM = 72 / 25.4
W, H = 210 * MM, 297 * MM          # A4 points
MARGIN = 18 * MM
TOL = 2.0                          # points of slack

EXPECT = {
    'flatout-what-things-take-up.pdf':   dict(fields=0),
    'flatout-wear-or-damage.pdf':        dict(fields=0),
    'flatout-what-rubbish-weighs.pdf':   dict(fields=0),
    'flatout-flat-inventory.pdf':        dict(fields=100),
    'flatout-bond-split-worksheet.pdf':  dict(fields=40),
    'flatout-bill-split-worksheet.pdf':  dict(fields=30),
    'flatout-move-out-countdown.pdf':    dict(fields=40),
    'flatout-end-of-tenancy-clean.pdf':  dict(fields=10),
}

fails = []


def check(name, ok, detail=''):
    if not ok:
        fails.append(f'{name}: {detail}')
        print(f'  FAIL  {name}  {detail}')


pdfs = sorted(DIR.glob('*.pdf'))
print(f'{len(pdfs)} PDFs\n')
check('all expected PDFs present',
      {p.name for p in pdfs} == set(EXPECT),
      f'extra/missing: {set(p.name for p in pdfs) ^ set(EXPECT)}')

for p in pdfs:
    r = PdfReader(str(p))
    fields = r.get_fields() or {}
    txt = ''
    for pg in r.pages:
        txt += pg.extract_text() or ''

    exp = EXPECT.get(p.name, {})
    n = len(fields)
    print(f'  {p.name:42s} {len(r.pages)} pp  {n:4d} fields  '
          f'{len(txt):5d} chars  {p.stat().st_size//1024:3d} KB')

    check(p.name + ' page size is A4',
          all(abs(float(pg.mediabox.width) - W) < 1 and abs(float(pg.mediabox.height) - H) < 1
              for pg in r.pages),
          str([(round(float(x.mediabox.width)), round(float(x.mediabox.height))) for x in r.pages]))
    check(p.name + ' has at least one page', len(r.pages) >= 1)
    check(p.name + ' fits in two pages', len(r.pages) <= 2, f'{len(r.pages)} pages')
    check(p.name + ' has extractable text', len(txt) > 300, f'{len(txt)} chars')
    check(p.name + ' field count', n >= exp.get('fields', 0),
          f'{n} fields, expected at least {exp.get("fields", 0)}')

    # no mojibake from the Helvetica encoding
    bad = re.findall(r'[\ufffd\x00-\x08\x0b\x0c\x0e-\x1f]', txt)
    check(p.name + ' no replacement or control characters', not bad, f'{len(bad)} found')
    for junk in ('â€', 'Ã¢', '\\u2019', '&amp;', '&#'):
        check(f'{p.name} no "{junk}" in text', junk not in txt)

    # branding present
    check(p.name + ' carries the brand and contact', 'FlatOut' in txt and '027 408 6895' in txt)
    check(p.name + ' carries the NZBN', '9429053975751' in txt)

    # every form field must sit inside the page, and be big enough to type in
    off, tiny, overlap = [], [], []
    boxes = []
    for pg_i, pg in enumerate(r.pages):
        for a in (pg.get('/Annots') or []):
            o = a.get_object()
            if o.get('/Subtype') != '/Widget':
                continue
            x0, y0, x1, y1 = (float(v) for v in o['/Rect'])
            x0, x1 = min(x0, x1), max(x0, x1)
            y0, y1 = min(y0, y1), max(y0, y1)
            if x0 < MARGIN - TOL or x1 > W - MARGIN + TOL or y0 < 0 or y1 > H:
                off.append(f'p{pg_i+1} [{x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f}]')
            is_btn = str(o.get('/FT', '')) == '/Btn'
            if not is_btn and ((x1 - x0) < 14 or (y1 - y0) < 7):
                tiny.append(f'p{pg_i+1} {x1-x0:.0f}x{y1-y0:.0f}')
            boxes.append((pg_i, x0, y0, x1, y1))
    check(p.name + ' no field outside the margins', not off, '; '.join(off[:3]))
    check(p.name + ' no field too small to type in', not tiny, '; '.join(tiny[:3]))

    # fields must not sit on top of each other
    for i in range(len(boxes)):
        pa, ax0, ay0, ax1, ay1 = boxes[i]
        for j in range(i + 1, min(i + 12, len(boxes))):
            pb, bx0, by0, bx1, by1 = boxes[j]
            if pa != pb:
                continue
            ox = min(ax1, bx1) - max(ax0, bx0)
            oy = min(ay1, by1) - max(ay0, by0)
            if ox > 2 and oy > 2:
                overlap.append(f'p{pa+1} {ox:.0f}x{oy:.0f}pt')
    check(p.name + ' no overlapping fields', not overlap, '; '.join(overlap[:3]))

    # text must not run off the bottom or past the right margin
    spill = []
    for pg_i, pg in enumerate(r.pages):
        parts = []
        pg.extract_text(visitor_text=lambda t, cm, tm, fd, fs: parts.append((t, tm[4], tm[5], fs)))
        for t, x, y, fs in parts:
            if not t.strip():
                continue
            if y == 0 and x == 0:
                continue                      # text matrix not composed for this run
            if y < 8 * MM or y > H - 4 * MM:
                spill.append(f'p{pg_i+1} y={y:.0f} "{t.strip()[:24]}"')
            if x > W - MARGIN + 6:
                spill.append(f'p{pg_i+1} x={x:.0f} "{t.strip()[:24]}"')
    check(p.name + ' no text off the page', not spill, '; '.join(spill[:3]))

    # text runs that overlap each other horizontally on the same baseline:
    # exactly the failure where a long first column ran over its neighbour
    collide = []
    for pg_i, pg in enumerate(r.pages):
        runs = []
        pg.extract_text(visitor_text=lambda t, cm, tm, fd, fs:
                        runs.append((t, tm[4], tm[5], fs or 8.5)))
        placed = [(t.rstrip(), x, y, fs) for (t, x, y, fs) in runs
                  if t.strip() and not (x == 0 and y == 0)]
        from collections import defaultdict
        byline = defaultdict(list)
        for t, x, y, fs in placed:
            byline[round(y, 1)].append((x, t, fs))
        for y, items in byline.items():
            items.sort()
            for i in range(len(items) - 1):
                x0, t0, fs0 = items[i]
                x1, _, _ = items[i + 1]
                # width of the run, in the font it was drawn at
                w = len(t0) * fs0 * 0.5           # Helvetica average advance
                if x0 + w > x1 + 1.5:
                    collide.append(f'p{pg_i+1} y={y:.0f} "{t0[:26]}" runs into the next column')
    check(p.name + ' no text colliding across columns', not collide, '; '.join(collide[:3]))

    # every field has a unique, non-empty name
    names = list(fields)
    check(p.name + ' field names unique', len(names) == len(set(names)),
          f'{len(names)} vs {len(set(names))}')
    check(p.name + ' no unnamed fields', all(names))

print(f'\n  {len(fails)} failures')
sys.exit(1 if fails else 0)
