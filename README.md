# PNG Squeeze — a lossless PNG re-encoder

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/szh1113/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/szh1113/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

An original lossless PNG re-encoder, built for the
[make.fun PNG squeeze bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
It reads each 1280×720 RGBA screenshot from `/input/<id>/image.png` and writes a
smaller, bit-exact re-encoding to `/output/<id>/image.png` — every pixel decodes
exactly, including the colour of fully transparent pixels.

## How it works

Everything in `main.ts` is written from scratch (Node 22, standard library only,
no network, deterministic — the work done depends only on the input bytes, never
on the clock or the environment):

- **PNG decode** — a small inflate + unfilter that handles every colour type, so
  the encoder works from the raw RGBA pixels.
- **Colour-type reduction** — each instance is analysed and re-encoded in its
  cheapest faithful form: palette (≤256 colours, count- and luminance-ordered),
  grey, grey+alpha, or RGBA, with a tRNS key where a single transparent colour
  can be factored out.
- **Per-row filter screening** — the best form/filter combination is chosen by
  actually compressing candidates with zlib (fixed filters, min-sum, pairs, and
  a per-row brute force with a 32 KiB dictionary context).
- **A zopfli-style DEFLATE** — hash-chain LZ77 matching (4-byte hash for the
  main chain, so chains stay short on photographic data, plus a most-recent
  3-byte table so length-3 matches are still found), an optimal-parsing forward
  dynamic program using fractional entropy costs, iterated dynamic Huffman
  (package-merge, max length 15), and block splitting at row-aligned ~128 KiB
  boundaries with greedy merging. Match results are computed once per master
  block into a compact breakpoint cache and reused by the greedy parse and
  both optimal-parse passes, which is what keeps the whole set inside the
  60-second wall budget. The final stream is kept only if it beats Node's
  zlib level 9 and level 6 on the same filtered data.

## Practice-set result

| instance | theme | scale bytes | output bytes | points |
|----------|-------|-------------|--------------|--------|
| i001 | flat | 13,547 | 11,943 | 745.6 |
| i002 | rich | 55,063 | 49,422 | 735.0 |
| i003 | alpha | 107,892 | 97,822 | 728.9 |
| i004 | grey | 110,521 | 98,070 | 741.8 |
| i005 | flat | 18,669 | 16,324 | 750.4 |
| i006 | rich | 185,295 | 169,155 | 724.7 |
| i007 | alpha | 64,285 | 59,243 | 719.0 |
| i008 | grey | 26,807 | 23,921 | 738.4 |

**Total practice score: 735,464** (house baseline fixed-paeth 1.0.0: 420,399;
reference compressor: about 760,000–790,000). Two runs produce byte-identical
outputs; the full practice set runs in ~54 s on the development VM, inside the
60 s budget.

## Usage

```
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the directories for local
runs (the same convention the kit's own tools use).
