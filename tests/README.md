# Test suite

Run a local server first: `python3 -m http.server 8790` from the repo root.

| Suite | What it covers |
|---|---|
| `t01_static.mjs` | Every page: duplicate ids, unlabelled controls, heading order, alt text, canonical, Open Graph, JSON-LD, title and description lengths, console errors |
| `t02_tools.mjs` | Every tool, every input. Junk values into every number field; all 29 wear-and-tear combinations; all 768 storage combinations; shares proved to sum back; script injection |
| `t03_responsive_a11y.mjs` | Ten widths 320–1920 with no sideways scroll, tap target sizes, keyboard tab order, dropdown open/close/Escape |
| `t04_pdfs.py` | Page size, pagination, field counts and positions, overlapping fields, text off the page, text colliding across columns |
| `t05_content.py` | Banned claims, style rules, prices, sitemap/canonical consistency, and that each tool's figures match its PDF |

```
node tests/t01_static.mjs && node tests/t02_tools.mjs && node tests/t03_responsive_a11y.mjs
python3 tests/t04_pdfs.py && python3 tests/t05_content.py
```

Two things worth knowing:

- `t04` grew a text-collision check after a defect was spotted by eye that
  every other check passed. It was then proved real by building a deliberately
  broken PDF and confirming it fires.
- The PDF font silently draws nothing for superscripts and a black box for
  macron vowels. Neither the font metrics nor text extraction reveal this —
  only rasterising and measuring ink does. `pdfkit.safe_text` guards it.
