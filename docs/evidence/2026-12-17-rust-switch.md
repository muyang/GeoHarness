# Rust switch — verification record (2026-12-17)

Environment: Node v22.22.1; Python 3.12.9; `geonexus-core 1.2.0` + `geonexus-sdk 1.2.0`; GeoHarness
GeoNodes on :8791/:8792, registry :8790, OGE bridge :8793; GGPG :9861; GeoKG :9871; LLM Qwen
(`deepseek-v4.1-flash-1214`).

## Checks

- `cargo test --workspace` — 303 passing (60 gh-core, 107 gh-api lib, 123 gh-api HTTP, 4+7+2 in other
  suites). Re-run after the importer changes that produced this record: see the final test log.
- `npm run dev` — builds the Rust server, starts GeoNodes, waits for the registry, starts the API and Vite.
  `/api/health` returned:

  ```json
  {"adapter":"local","area":"wuhan","geocard":"rust","llm":true,"ok":true,
   "registry":{"cards":828,"users":1}}
  ```

  Vite: http://127.0.0.1:8188/ (HTTP 200). Node cards: gh-data-01 7, gh-compute-01 26; OGE 118; GGPG 672.
- Store migration: a store written by the TypeScript server was loaded; its users/projects/settings/sessions
  were usable (`benchadmin` login), and its missing seed cards were backfilled. `userCards`/`passwordHash`/
  `createdAt` were accepted.
- Catalogue: 828 cards (TS reference: 827 in this environment). The 27 generic local-node skill imports were
  filtered; `gc:skill/uncertainty-note` keeps `report.uncertainty` rather than being shadowed by the node's
  generic skill card.
- Web build/typecheck (reference) passed before the switch.

## Plan-only benchmark (`bench/complex-tasks.json`, no `--run`)

| Server | discovery | composability |
| --- | --- | --- |
| TypeScript reference | 24/30 | 24/30 |
| Rust baseline | **15/30** | **27/30** |

Raw: `bench-2026-12-17.json` (TypeScript) and `bench-rust-2026-12-17.json` (Rust). Rust discovery failures:
`yunnan-elev`, `mcda-wuhan-transit`, `mcda-wuhan-transit-zh`, `mcda-africa-health`,
`rate-hospitals-wuhan`, `tiled-kenya-hospitals`, `change-kenya-pop`, `mcda-growth-transit`,
`change-africa-forest`, `change-zh-wuhan`, `world-default-zh`, `gap-tanzania-drc-hospitals`,
`trend-kenya-pop`, `trend-zh-kenya`, `fallback-wuhan`.

## Execution spot check (Rust dev stack)

`GH_BENCH_URL=http://127.0.0.1:8787 … npx tsx scripts/bench.mts --run wuhan-followup`:

```
✓ ✓ ✗ ✗  wuhan-followup  19.9s
discovery 1/1 · composability 1/1 · execution 0/1 · acceptance 0/1
```

Error: `[2003] Skill 'choropleth' failed: input worldpop-2020-6f37bccee764f690.tif is not on this node and
the caller sent no URI`. The TypeScript reference had completed local executions in its earlier spot check.
