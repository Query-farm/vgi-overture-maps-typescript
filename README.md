<p align="center">
  <img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="Vector Gateway Interface (VGI)" width="320">
</p>

<p align="center"><em>A Query.Farm VGI worker for DuckDB.</em></p>

# Query Overture Maps Buildings, Places & Roads with SQL in DuckDB

> **vgi-overture-maps-typescript** · a [Query.Farm](https://query.farm) VGI worker · written in TypeScript · data from the Overture Maps Foundation

[![CI](https://github.com/Query-farm/vgi-overture-maps-typescript/actions/workflows/ci.yml/badge.svg)](https://github.com/Query-farm/vgi-overture-maps-typescript/actions/workflows/ci.yml)
[![vgi worker: query.farm](https://query.farm/media-kit/shields/vgi-worker.svg)](https://query.farm)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)

Query [Overture Maps](https://docs.overturemaps.org) — global open map data for buildings, places,
roads, administrative divisions, addresses, and base layers — as SQL tables in DuckDB.

A TypeScript port of the [Python worker](https://github.com/Query-farm/vgi-overture-maps), built on
[vgi-typescript](https://github.com/Query-farm/vgi-typescript). Runs on Cloudflare Workers, as a signed
local executable, or on Bun (stdio + HTTP). The worker serves only metadata: every scan runs in
*your* DuckDB straight against Overture's public GeoParquet on S3.

The default data snapshot is [2026-11-18.0](https://docs.overturemaps.org/blog/2026/11/18/release-notes/),
with frozen schemas regenerated from that release. Requires a VGI extension speaking protocol **3**
(`vgi.v3`) — the Haybarn 2.0 / DuckDB 2.0 `vgi` extension. Haybarn 1.5 clients cannot attach.


## Quick start

### Attach the hosted demo — nothing to install

This worker runs on Cloudflare Workers at **https://vgi-overture.rusty-bb6.workers.dev**. Attach it from
[Haybarn 2.0](https://pypi.org/project/haybarn-cli/) (`uvx haybarn-cli`):

```sql
INSTALL vgi FROM community; LOAD vgi;
SET s3_region = 'us-west-2';
ATTACH 'overture' AS overture (TYPE vgi, LOCATION 'https://vgi-overture.rusty-bb6.workers.dev');

SELECT names.primary AS name, basic_category, confidence
FROM overture.places.place
WHERE bbox.xmin BETWEEN 4.88 AND 4.91 AND bbox.xmax BETWEEN 4.88 AND 4.91
  AND bbox.ymin BETWEEN 52.36 AND 52.38 AND bbox.ymax BETWEEN 52.36 AND 52.38
  AND basic_category = 'restaurant'
ORDER BY confidence DESC
LIMIT 25;
```

Stock **DuckDB 2.0** loads the same extension from the Query.Farm repository:

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm; LOAD vgi FROM query_farm;
SET s3_region = 'us-west-2';
ATTACH 'overture' AS overture (TYPE vgi, LOCATION 'https://vgi-overture.rusty-bb6.workers.dev');
```

### Run it on your own machine

The release ships a signed single-file executable per platform; the `vgi` extension downloads,
verifies and launches it for you:

```sql
ATTACH 'overture' AS overture (TYPE vgi, LOCATION 'github-auto://Query-farm/vgi-overture-maps-typescript@v0.1.0');
```

Prebuilt binaries cover macOS (Apple silicon), Linux (x86-64 and arm64) and Windows (x86-64).
`github-auto://` takes a release tag; change `@v0.1.0` to move to a newer release.

### Other ways to run it

- **Manual download.** Download the archive for your platform from the
  [releases page](https://github.com/Query-farm/vgi-overture-maps-typescript/releases), verify it against its `.sha256`
  file (a cosign `.cosign.bundle` and a build-provenance attestation are published alongside —
  `gh attestation verify <archive> -R Query-farm/vgi-overture-maps-typescript`), unpack it, and set `LOCATION` to the
  extracted worker executable.
- **From source** with [Bun](https://bun.sh) 1.3+:
  ```bash
  git clone https://github.com/Query-farm/vgi-overture-maps-typescript.git && cd vgi-overture-maps-typescript
  bun install --frozen-lockfile
  ```
  ```sql
  ATTACH 'overture' AS overture (TYPE vgi, LOCATION 'bun run /abs/path/to/vgi-overture-maps-typescript/src/bin/worker.ts');
  ```
- **Your own Cloudflare account:** `bunx wrangler deploy` (see below).

## The worker ships no data

Overture is published as GeoParquet on a public S3 bucket, and your DuckDB already knows how to read
it. So this worker is a pure **metadata layer** — a catalog of tables, one per Overture type, grouped
into theme schemas. Each table delegates its scan to your own DuckDB's `read_parquet`, so:

- the parquet read happens entirely on your machine, at your network's speed;
- `bbox` predicates prune row groups natively (no spatial extension needed);
- nothing is proxied through the worker, and no query text ever leaves it.

## Four-corner bbox filters are mandatory

An un-filtered `SELECT * FROM overture.buildings.building` would drag hundreds of GB across the
network. Every table therefore requires `WHERE` predicates on all four bbox corners, enforced by the
VGI extension's optimizer **before any byte is read**:

```
Binder Error: Table 'overture.places.place' requires WHERE filters on:
bbox.xmin, bbox.xmax, bbox.ymin, bbox.ymax. Missing: bbox.xmax, bbox.ymin, bbox.ymax.
```

Need a genuine full scan (an aggregate, a schema check)? Use the escape hatch, which is not enforced:

```sql
DESCRIBE SELECT * FROM overture.main.overture_read('places', 'place') LIMIT 0;
SELECT * FROM overture.main.overture_read('places', 'place', '2026-11-18.0');
```

## Catalog

| Schema (theme)   | Tables (types)                                                            |
|------------------|---------------------------------------------------------------------------|
| `addresses`      | `address`                                                                 |
| `base`           | `bathymetry`, `infrastructure`, `land`, `land_cover`, `land_use`, `water` |
| `buildings`      | `building`, `building_part`                                               |
| `divisions`      | `division`, `division_area`, `division_boundary`                          |
| `places`         | `place`                                                                   |
| `transportation` | `segment`, `connector`                                                    |
| `gers`           | `registry`, `changelog` — GERS ids, lifecycle, provenance                 |
| `main`           | *(the `overture_read` macro)*                                             |

Every table carries per-column comments (`DESCRIBE`, `duckdb_columns()`), a primary key on the GERS
`id`, declared foreign keys for the documented join paths, and rich tags — Markdown docs, LLM-tuned
descriptions with the enum vocabularies and join keys, and runnable example queries.

### Semantic model

The catalog publishes the stable semantic identity `farm.query.overture_maps`. All 17 physical
tables are semantic entities at one row per GERS `id`, independent of the alias used to attach the
worker. Feature entities expose useful scalar properties, a `feature_count` measure, and the four
bounded spatial dimensions `bbox_xmin`, `bbox_xmax`, `bbox_ymin`, and `bbox_ymax`; GERS registry and
changelog entities use the more accurate `record_count` measure name.

The bounding-box members use a shared member template for their common
dimension type, WGS84 `deg` unit, and hidden status. Each expanded member keeps
an explicit semantic `column_path` such as `["bbox", "xmin"]`, which compiles
to DuckDB struct access like `bbox.xmin`. A semantic request must
filter all four, exactly like direct SQL, so compilation cannot accidentally turn a local question
into an unbounded Overture scan. Units use UCUM-compatible spellings where applicable: `deg` for
WGS84 coordinates, `m` for heights/elevation/depth, and `1` for counts and dimensionless values.

The shared GERS identifier, bounding-box axes, release version, theme, and
feature type publish stable `conformance_id` values across entities. Multi-fact
requests can therefore align those dimensions explicitly with `branch_members`;
matching member names alone never imply conformance. Reusable population
measures are also modeled where the business rule is stable:
`high_confidence_feature_count` owns `confidence >= 0.5` for places, while GERS
changelog sources publish `added_record_count` and `removed_record_count`.
Their literals are parameterized by the compiler and do not replace each
source's mandatory ID or four-corner bounding-box filters.

For example, save this as `request.json`:

```json
{
  "measures": [
    {
      "catalog_id": "farm.query.overture_maps",
      "entity_id": "place",
      "member_id": "feature_count",
      "alias": "n_places"
    }
  ],
  "dimensions": [
    {
      "catalog_id": "farm.query.overture_maps",
      "entity_id": "place",
      "member_id": "category"
    }
  ],
  "filters": {
    "and": [
      {"member": "bbox_xmin", "operator": "between", "values": [4.88, 4.91]},
      {"member": "bbox_xmax", "operator": "between", "values": [4.88, 4.91]},
      {"member": "bbox_ymin", "operator": "between", "values": [52.36, 52.38]},
      {"member": "bbox_ymax", "operator": "between", "values": [52.36, 52.38]}
    ]
  },
  "order": [{"member": "n_places", "direction": "desc"}],
  "limit": 20,
  "compile_only": true
}
```

Compile it without executing the generated query:

```bash
vgi-lint semantic-compile "bun run $PWD/src/bin/worker.ts" \
  --as overture --no-install --no-spatial --request request.json
```

The model includes the two optional-to-one equi-joins
`building_part.building_id → building.id` and `division_area.division_id → division.id`. It also
describes repeated-key joins (`segment.connectors → connector.id` and
`division_boundary.division_ids → division.id`) and spatial containment from places to division
areas using typed predicates. Those latter relationships are honestly many-to-many, so the
single-fact compiler exposes them in discovery but rejects unsafe enrichment traversal. Every
feature entity also has a discriminator-qualified relationship to its GERS registry row: the ID
equality is paired with a parameterized `path = 'theme=…/type=…'` condition.

Geometry and repeated members used by relationships are hidden implementation dimensions. The
semantic contract contains no raw SQL escape hatch; arbitrary geometry calculations still belong
in direct SQL or in a future typed expression operator.

The fixed-schema `gers.changelog_at(release)` table macro is also a semantic entity named
`historical_changelog`. Its `release` argument is exposed as a required scalar semantic parameter,
and its measure is `record_count`. DuckDB currently discovers untyped macro parameters as `"NULL"`,
so the release is not also exposed as a typed parameter-backed output dimension. `bridge_for`
remains intentionally outside the semantic model:
its complete output contract and defensible row grain need to be established before agents should
treat it as governed rather than ordinary SQL.

`vgi-agent-tests.yaml` holds private reference queries for agent acceptance. The catalog exposes
only task names and prompts.

### GERS identity

Every feature carries a stable GERS id. The `gers` schema tracks those ids rather than the features:

```sql
-- is an id I stored months ago still live, and when did it last change?
SELECT first_seen, last_seen, last_changed FROM overture.gers.registry
WHERE id = 'fea28f69-7afa-460c-b270-61ef74cd340c';

-- what was added near me in this release?
SELECT theme, type, count(*) FROM overture.gers.changelog
WHERE change_type = 'added'
  AND bbox.xmin BETWEEN 4.88 AND 4.91 AND bbox.xmax BETWEEN 4.88 AND 4.91
  AND bbox.ymin BETWEEN 52.36 AND 52.38 AND bbox.ymax BETWEEN 52.36 AND 52.38
GROUP BY theme, type;
```

These require **either** an `id` filter **or** all four bbox corners. Provenance (GERS id ↔ source
record) is a macro instead — `bridge_for('osm','buildings','building')` — because its
files carry no usable statistics on `id`, so the partition has to be named up front.

### Geometry

`geometry` is typed `GEOMETRY('OGC:CRS84')` — a core DuckDB type since 1.5, so no extension is needed
to receive it. To *operate* on it, `LOAD spatial;` once per session:

```sql
LOAD spatial;
SET geometry_always_xy = true;
SELECT names.primary AS name, round(ST_Area_Spheroid(geometry)) AS area_m2
FROM overture.base.water
WHERE bbox.xmin BETWEEN 4.88 AND 4.91 AND bbox.xmax BETWEEN 4.88 AND 4.91
  AND bbox.ymin BETWEEN 52.36 AND 52.38 AND bbox.ymax BETWEEN 52.36 AND 52.38
  AND ST_GeometryType(geometry) IN ('POLYGON','MULTIPOLYGON')
ORDER BY area_m2 DESC LIMIT 10;
```

Set `geometry_always_xy = true` for Overture's longitude/latitude coordinate order.
Use `ST_Area_Spheroid` / `ST_Length_Spheroid` for real m² / m — plain `ST_Area` / `ST_Length` return
square-degrees / degrees on lon-lat data. Nested columns use dot access (`names.primary`, `bbox.xmin`).

## Running it locally

```bash
bun install

# stdio — DuckDB spawns the worker as a subprocess
ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts');

# or as an HTTP server
make serve   # http://localhost:8000
```

## Development

```bash
make typecheck       # tsc --noEmit
make test-unit       # offline catalog tests (bun test, ~150 ms)
make test-stdio      # sqllogictest over stdio (real S3)
make test-http       # sqllogictest over a local HTTP server
make lint            # vgi-lint metadata-quality gate

make freeze-schemas                        # re-snapshot Overture schemas
make freeze-schemas RELEASE=2026-11-18.0   # ...for a specific release

make deploy          # Docker -> Fly.io
make cf-deploy       # Cloudflare Workers
```

`overture_schemas.json` holds one frozen Arrow schema per theme/type and is imported at build time,
so the worker starts with no I/O at all. Re-run `make freeze-schemas` whenever you bump
`DEFAULT_OVERTURE_RELEASE` in `src/overture.ts` — Overture publishes monthly and retires releases
after roughly 60 days.

See [CLAUDE.md](./CLAUDE.md) for the architecture, the native-delegation mechanism, and the
differences from the Python worker.
## Executed notebook

[How confidence changes a bounded place population](notebooks/README.md) demonstrates native catalog delegation, a recorded geographic subset, and a separate confidence-threshold experiment with a portable worker launch.

## Authorship & License

Written by [Query.Farm](https://query.farm). Released under the [MIT License](LICENSE).

Map data © Overture Maps Foundation, under the per-theme open licenses (CDLA-Permissive 2.0 for
most themes, ODbL for transportation).

Copyright 2026 Query Farm LLC - https://query.farm
