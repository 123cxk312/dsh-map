# rpg_dungeon_2 v12

- game: `rpg_maker_vxace_dungeon`
- name: rpg_dungeon_2
- status: completed
- size: 14x18
- tile: 64px
- screen: 1660x1725
- calibration: affine2d rmse=0
- chunk: 64x64 x 1x1
- hash profile: `dsh-map/hash/2`
- content hash: `sha256:5f4463a125216349a81035513d2f5d07a1ce77de2c4b2c310203129e3bb4ef6e`
- visual hash: `sha256:ab5ed1a9453e507c33d71f88f686b0cf8236758d7f1f5b6ee7ed7b7c03f99946`
- files hash: `sha256:0b33bf0a0c59cdf3401224391db7af5ed4eb47a11e4965b0be8ffc512125e3dd`

## Files

- `base.json` — BASE metadata, entities, derived data
- `chunks/<cx>_<cy>/walkable.bin` — 64x64 walkable bitboards, stride 8
- `chunks/<cx>_<cy>/terrain.rle` — semantic terrain (void/floor/wall)
- `chunks/<cx>_<cy>/solid.bin` — side-view solid layer, when present
- `visual.json` / `visual.bin` / `visual.png` / `map.characters.png` — static visual map (NPCs only), when present
- `dyn/state.json` / `dyn/player.png` — runtime facts (dyn/2; dyn/1 readable) and sprites, when present; never packaged or hashed into static files
- `var/<var_id>.json` — conditional state overlay (quest/save), not packaged or hashed into static files
- `var/<var_id>.preview.png` / `.svg` — VAR preview, when generated
- `log/events.jsonl` — append-only runtime event log, never packaged or hashed into static files
- `vision.json` — vision source summary, when present
- `preview.png` — overlay preview (walls, roads, regions, routes, entities)
- `preview.svg` — vector/debug preview
- `validation.json` — B-01..B-26 results
- `meta.json` — manifest, hashes, tool version, timestamps

## Hash recipe

`content_hash` (profile `dsh-map/hash/2`):

1. Parse `base.json`. Physically delete top-level `hash`, `meta`, `version`, `name`, `ext` (delete the keys; do not set them to `null`).
2. Inside `meta`, physically delete the 5 volatile keys `status`, `verified_at`, `completed_at`, `completed_by`, `freeze_hash`; additionally exclude `confidence`, `source`, `author`. `meta` then does not participate in the content hash.
3. Canonical JSON: recursively sort object keys by UTF-16 code unit, emit no whitespace, preserve array order, drop `undefined` object keys, serialize numbers with ECMAScript `JSON.stringify` (reject NaN/Infinity), encode as UTF-8.
4. Preimage: UTF-8 `"dsh-map/hash/2\n"` + canonical JSON + UTF-8 `"\n"`, then for each present layer in fixed order `walkable`, `solid`, `terrain`, `ladders`: UTF-8 `"<name>\0<byteLength>\0"` + decoded layer bytes.
5. Layers are `width*height`, row-major: walkable `0=blocked,1=walkable`; solid `0=empty,1=solid`; terrain `0=void,1=floor,2=wall`; ladders `0=not a ladder,1=ladder`, and every ladder tile is also `walkable=1`. The hash consumes decoded per-tile bytes; raw bitboard LSB-first packing (`bit = x & 7`), chunk padding and raw chunk bytes are storage-only and excluded.
6. SHA-256, lowercase hex, prefix `sha256:`.

`visual_hash` (profile `dsh-map/visual-hash/2`): canonical JSON over `tileSize`, `origin`, `grid`, `screen`, `calibration`, the per-cell terrain texture hash (not atlas index), and **static NPC** characters sorted by id (`id/kind/pos/confidence/sprite hash`). The player is not part of visual.json/visual.bin; it lives in `dyn/`. Timings, warnings, PNG bytes and atlas layout are excluded.

`dyn_hash`: `sha256("<dyn_schema>\n" + base_hash + "\n" + canonicalJson({schema,map_id,base_hash,rev,tick,actors,changes}) + sorted sprite frames)`. New writes use `dsh-map/dyn/2`; `dyn/1` remains readable. It binds actor facts to the current base but is excluded from `set_hash`, `manifest_hash` and `files_hash`.

`var_set_hash`: `sha256("dsh-map/var-set/1\n" + canonicalJson({schema,map_id,vars:[...]}))` over active VAR patches sorted by priority/id; nested JSON keys are sorted, arrays are normalized before hashing. It is a query/route cache key only and never enters `set_hash` or `files_hash`.

`snapshot_hash`: `sha256("dsh-map/snapshot/1\n" + canonicalJson({base_hash,var_set_hash}))`; the merged BASE+VAR snapshot is read-only.

`world snapshot`: `sha256("dsh-map/world/1\n" + canonicalJson({base_hash,var_set_hash,dyn_hash}))`; DYN facts are projected by TTL at read time and never written back.

`freeze_hash`: `visual_hash == null ? content_hash : sha256("dsh-map/freeze/2\n" + content_hash + "\n" + visual_hash)`.

`meta.files` records SHA-256 for every delivered static file (including `visual.*`, excluding `dyn/**`, `var/**` and `log/**`). Verify with `node lib/mapforge.js verify <id> --files` or `node tools/verify-map.mjs maps/<id>`.

`log/events.jsonl` is append-only JSONL: one event per line, required `seq/t/type/map_id/source/v`, optional `session/actor/payload`. It is runtime/audit data and never enters `files_hash`, `set_hash` or `manifest_hash`.

## Rebuild

```powershell
node lib/mapforge.js build-image --id rpg_dungeon_2 \
  --stitched 'stitched.png' \
  --characters "C2:npc:screen:958,1215;C1:player:screen:510,447" --source-scale 2 --dedup 95 --out maps
```

## Validation

pass: 16 | fail: 0 | skip: 6 | unmeasured: 4

A `skip` means this map has no such feature. `unmeasured` means the check applies but the report
cannot decide it — the evidence is absent, or the check only verifies a precondition. Neither is a
pass.

| check | name | status | metric |
|---|---|---|---|
| B-01 | schema | pass | 0 errors |
| B-02 | coordinate round-trip | unmeasured | max=0.000 p95=0.000 samples=1004 |
| B-03 | entity bounds | pass | 0 out of bounds |
| B-04 | duplicate ids | pass | 0 duplicates |
| B-05 | key POI reachability | pass | 1/1 reachable |
| B-06 | critical chokepoints | unmeasured | 7 chokes |
| B-07 | region boundaries | pass | 4 regions, 0 bad, 0 overlaps |
| B-08 | route wall penetration | pass | 0/1 bad |
| B-09 | distance matrix | pass | worst=0.00% |
| B-10 | load performance | pass | 22.3ms |
| B-11 | memory | unmeasured | 0.00MB decoded layers + base JSON |
| B-12 | readability and audit | pass | preview=true auditMissing=0 |
| B-13 | jump links | skip | 0 links |
| B-14 | first-person rays | skip | not a first-person map |
| B-15 | point-click hotspots | skip | not a point-click map |
| B-16 | chunk locality | pass | chunked layout |
| B-17 | lane graph | skip |  |
| B-18 | multi-view consistency | unmeasured |  |
| B-19 | hash profile | pass | dsh-map/hash/2 |
| B-20 | content hash | pass | sha256:5f4463a12521 |
| B-21 | visual hash | pass | sha256:ab5ed1a9453e |
| B-22 | file integrity | pass | 0 issues |
| B-23 | static/dyn boundary | pass | base=0 visual=0 dyn=0 |
| B-24 | VAR overlay | skip |  |
| B-25 | DYN facts | pass | schema=dsh-map/dyn/2 actors=1 issues=0 |
| B-26 | LOG integrity | skip |  |

## Query

```text
map({op:"status", map_id:"rpg_dungeon_2"})
map({op:"card", map_id:"rpg_dungeon_2", scope:"brief"})
nav({op:"route", map_id:"rpg_dungeon_2", from:"S1", to:"C2"})
```

## Known limitations

- Screenshot reconstruction is a draft; verify doors/portals manually before freeze.
- Auto regions use erosion + connected components; override in `config/<map_id>.regions.json` if needed.
- Preview overlays are generated from BASE + visual artifacts; rerun `mapforge finalize <id>` after edits.
