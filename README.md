# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/exrazor01-creator/png-squeeze-01-run-20261127-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/exrazor01-creator/png-squeeze-01-run-20261127-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the
smallest PNG it can. One program, `main.ts` at the repository root (Node 22,
standard library only), answers a whole set of 8 instances in one run:
it reads `/input/<id>/image.png` and writes `/output/<id>/image.png`,
lossless, every pixel's red, green, blue and alpha decoded exactly.

## How it works

Per instance, in one deterministic run (no clock, no randomness, no network):

1. **Decode** the stored RGBA PNG to raw pixels.
2. **Analyse** the pixels: opaque? grey? at most 256 colours? one fully
   transparent value that a tRNS key can stand for?
3. **Screen every lossless colour form** — palette by count, palette by
   luminance, grey, grey+alpha, RGB, RGBA, plus a tRNS key where one fits —
   each with every filter strategy (fixed 0–4, minimum-sum, per-row brute
   force weighed by zlib), keeping the smallest by zlib level 6.
4. **Banded filters** for the winning multi-byte form: rows in bands of 16
   share one strategy, picked per band by zlib level 6 with the 32 KiB
   before the band as dictionary, so flat UI, text, gradients and photo
   patches each get the filter they want.
5. **Compress** the best few candidates three ways and keep the smallest
   stream that round-trips: a hand-written LZ77 + dynamic Huffman deflate
   (hash chains, lazy matching, package-merge length-limited codes) and
   zlib level 9 with the default and filtered strategies.

## Run

```sh
node main.ts
```

`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override `/input` and
`/output`. On the kit's practice set it scores 722,717 of 1,000,000
(house baseline fixed-paeth: 420,399), answering all 8 instances in
about 25 seconds on one CPU, inside the 60-second wall.

## Structure

- `main.ts` — the whole program: PNG codec, colour-form screening, banded
  filter choice, hand-written deflate, whole-set driver
- `LICENSE` — MIT
