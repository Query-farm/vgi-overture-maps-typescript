# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

VGI worker that exposes [Overture Maps](https://docs.overturemaps.org) open map data — buildings,
places, transportation, divisions, addresses, and base layers — as queryable SQL **tables** in DuckDB.
Uses the VGI (Vector Gateway Interface) protocol to communicate with DuckDB's VGI extension.

This is a **TypeScript port** of the Python worker at `~/Development/vgi-overture-maps`, built on
[vgi-typescript](https://github.com/Query-farm/vgi-typescript) (`~/Development/vgi-typescript`). It
runs on Bun (stdio + HTTP) and on Cloudflare Workers. See "Differences from the Python worker" below.

**The worker proxies no data.** Overture is distributed as GeoParquet on a public S3 bucket, and the
*client's* DuckDB already has everything needed to read it efficiently. So this worker is a pure
**metadata layer**: a VGI catalog of **Tables** (one per Overture type, grouped into theme schemas)
plus a generic **table macro**. Each Table delegates its scan to client-side `read_parquet` via VGI's
`ScanFunctionResult` mechanism, so the actual parquet read happens on the caller's DuckDB with native
GeoParquet `bbox` row-group pruning. There are no table functions, no Arrow batches, no data fetching —
the worker only ships catalog metadata. The `FunctionRegistry` is deliberately empty.

A query like

```sql
SELECT id, names FROM overture.places.place
WHERE bbox.xmin BETWEEN 4.85 AND 4.92 AND bbox.xmax BETWEEN 4.85 AND 4.92
  AND bbox.ymin BETWEEN 52.36 AND 52.39 AND bbox.ymax BETWEEN 52.36 AND 52.39;
```

runs entirely on the caller's DuckDB. The `bbox` predicate is pushed down into the parquet scan by
the client's own DuckDB (bbox is a struct-of-doubles column with parquet min/max stats — no spatial
extension needed for pruning), so only matching row groups are fetched from S3.

### Mandatory four-corner bbox filter

Every Overture Table declares
`requiredFilters: [["bbox.xmin"],["bbox.xmax"],["bbox.ymin"],["bbox.ymax"]]` — four singleton
AND-groups, so all four corners are required. The VGI extension's `VgiRequiredFiltersOptimizer`
pass enforces this at bind / optimize time: queries that don't constrain all four corners are
rejected with a `BinderException` **before** any S3 byte is read. Example error:

```
Binder Error: Table 'overture.places.place' requires WHERE filters on:
bbox.xmin, bbox.xmax, bbox.ymin, bbox.ymax. Missing: bbox.xmax, bbox.ymin, bbox.ymax.
Add predicates targeting those columns (or a filter on a parent struct) to avoid
scanning the entire table.
```

The enforcement is **prefix-aware**: a single filter on the whole `bbox` struct (e.g.
`WHERE main.bbox = small.bbox` from a join) satisfies all four child-path requirements, because the
parent equality is at least as constraining as the four-corner conjunction.

The escape hatch is the `overture.main.overture_read(theme, feature_type[, release])` macro, which is
intentionally not enforced — use it for aggregate counts, schema introspection, or any other
genuinely-needs-full-scan workflow (and document the bytes you're about to read).

## Development Setup

Bun + npm packages — no venv, no vendoring. `@query-farm/vgi` and `@query-farm/vgi-rpc` come from
npm (aliased as `vgi` / `vgi-rpc` in `package.json`).

```bash
bun install
```

## Commands

```bash
# Typecheck + the offline unit suite (~150 ms, no network)
make typecheck
make test-unit          # bun test tests/

# Run the worker directly (stdio mode, for DuckDB ATTACH)
make worker             # bun run src/bin/worker.ts

# Run the HTTP server
make serve              # VGI_SIGNING_KEY=dev bun run src/bin/serve.ts

# SQL integration tests (real Overture S3, via the DuckDB VGI extension)
make test-stdio         # worker as a subprocess
make test-http          # boots a local HTTP server, tests, stops it
make test-cloud         # against the deployed Fly.io service
make test-cf            # against the deployed Cloudflare Worker
make test               # unit + stdio + http

# Metadata-quality gate (the linter CI runs)
make lint

# Re-snapshot the frozen schemas (run whenever DEFAULT_OVERTURE_RELEASE bumps)
make freeze-schemas
make freeze-schemas RELEASE=2026-04-23.0

# Pin a specific Overture release at runtime
OVERTURE_RELEASE=2026-04-23.0 bun run src/bin/worker.ts

# Deploy
make deploy             # Docker -> Fly.io
make cf-deploy          # Cloudflare Workers
```

Query a deployed/local worker from haybarn (built with VGI + httpfs + parquet + spatial):

```sql
SET s3_region='us-west-2';
ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts');
SELECT * FROM overture.places.place
  WHERE bbox.xmin BETWEEN 4.85 AND 4.92 AND bbox.xmax BETWEEN 4.85 AND 4.92
    AND bbox.ymin BETWEEN 52.36 AND 52.39 AND bbox.ymax BETWEEN 52.36 AND 52.39
  LIMIT 5;
```

## Architecture

| File | Role |
|------|------|
| `src/overture.ts` | Release constants, the theme→types map, S3 URL builder, `BBOX_REQUIRED_FILTERS` |
| `src/schemas.ts` | Frozen-schema manifest loading + `geoarrow.wkb` geometry tagging |
| `src/column-comments.ts` | Per-column documentation (common / geometry / per-type layers) |
| `src/metadata.ts` | All catalog / schema / table tags, example queries, agent test tasks, categories |
| `src/semantic.ts` | Semantic entities, explicit nested paths, units, measures, typed relationships, and static macro result schemas |
| `src/catalog.ts` | `buildCatalog()` → `CatalogDescriptor`, and `OvertureCatalog` (scan delegation, versions) |
| `src/auth.ts` | Optional OIDC id_token verification for the HTTP server |
| `src/bin/{worker,serve,cf}.ts` | stdio / Bun HTTP / Cloudflare entry points |
| `scripts/freeze-schemas.ts` | Regenerates `overture_schemas.json` from live S3 via DuckDB |

The three entry points share `src/catalog.ts`, which imports **values** from `vgi/worker-cf` (the
workerd-safe facade, which resolves the flechette Arrow backend under the workerd export condition)
and **types** from `vgi` (types are erased at build time, and the root entry carries the full
descriptor surface). Keep that split when editing — a value import from `vgi` in a shared module
breaks the Cloudflare bundle.

### Why Tables (with native delegation) instead of Views

Earlier revisions of the Python worker exposed each Overture type as a VGI **View** whose SQL was
`SELECT * FROM read_parquet('s3://...')`. That worked (the client's DuckDB ran the SQL natively) but
Views can't enforce a `WHERE` clause — users were happily running un-filtered `SELECT * FROM
overture.places.place` and dragging hundreds of GB through their network. We need bind-time
enforcement, so each type is a **Table**, not a View.

The trick: Tables in VGI normally back their scans with a worker-side function. We don't want
worker-side scanning (the worker would proxy parquet bytes — exactly what we're avoiding). So
`OvertureCatalog.tableScanFunctionGet` returns `{function_name: "read_parquet", arguments: <arg_0 =
s3_url>, required_extensions: ["parquet","httpfs"]}`. The VGI extension's
`VgiTableEntry::GetScanFunctionImpl` recognises the SYSTEM_CATALOG function name and eagerly binds
`read_parquet` itself, then returns a small **marker** placeholder whose bind_data carries the bound
native TableFunction. `VgiRequiredFiltersOptimizer` (post-optimize) walks the plan, enforces this
Table's `requiredFilters` against `LogicalGet::table_filters`, then swaps the marker out for the real
native bind. After the optimizer pass the plan looks like a vanilla `read_parquet` scan — no thunks,
no callback wrapping, no proxying.

**Note:** the declarative `TableDescriptor` path in vgi-typescript only inlines a `scan_function` for
tables that are *purely* function-backed (`function` set, no explicit `columns`). Our tables declare
explicit `columns`, so they take the per-call `catalog_table_scan_function_get` dispatch — which is
what we want, since the URL is release-dependent. The wire shape we return is the raw dict, not a
`ScanFunctionResult` object: positional args ride in a one-row Arrow batch keyed `arg_<index>`.
`examples/common.ts` in vgi-typescript (`rff_parquet` / `rff_hive`) is the reference for this pattern.

### Catalog structure

Catalog name **`overture`**, one **schema per Overture theme**, one **Table per type** (mirrors the
S3 layout `theme=<t>/type=<ty>`). Built by `buildCatalog(release)` from the `THEME_TYPES` map:

| Schema (theme)   | Tables (types)                                                            |
|------------------|---------------------------------------------------------------------------|
| `addresses`      | `address`                                                                 |
| `base`           | `bathymetry`, `infrastructure`, `land`, `land_cover`, `land_use`, `water` |
| `buildings`      | `building`, `building_part`                                               |
| `divisions`      | `division`, `division_area`, `division_boundary`                          |
| `places`         | `place`                                                                   |
| `transportation` | `segment`, `connector`                                                    |
| `gers`           | `registry`, `changelog` *(+ macros `changelog_at`, `bridge_for`)*         |
| `main`           | *(macro only: `overture_read`)*                                           |

`defaultSchema = "places"`. Each Table declares `columns` (from the frozen manifest),
`columnComments`, `requiredFilters`, `primaryKey` (`id`), `notNull` (`id`, `geometry`, `bbox`),
`foreignKey` for the two documented join paths, `tags`, and a `comment` that restates the bbox
requirement.

### GERS — identity and provenance

Overture publishes **four** top-level datasets, not one. Besides `release/` (the themed features),
the same bucket carries `registry/`, `changelog/<release>/`, and `bridgefiles/<release>/`. The
`gers` schema exposes them. Two things drove the design:

**Retention asymmetry.** `release/` keeps only ~2 releases; changelog and bridge files retain 17+.
For history whose feature data is already retired, these are the only record — hence
`changelog_at(release)` and `bridge_for`'s `release` argument.

**Required filters are CNF, so "id OR bbox" is expressible directly:**
`[["id","bbox.xmin"],["id","bbox.xmax"],["id","bbox.ymin"],["id","bbox.ymax"]]` reads as
`(id ∨ xmin) ∧ (id ∨ xmax) ∧ …` — an `id` filter satisfies all four groups at once, otherwise all
four corners are owed. Never a full scan either way.

**Bridge files are a macro, not a table — and this is the important part.** A table's scan URL is
fixed at catalog-build time, so no `WHERE` clause can narrow it, and `requiredFilters` only
*rejects* queries; it cannot make one cheaper. Inspecting the parquet footers shows why that
matters here:

| | row-group stats on `id` | result |
|---|---|---|
| `registry` (50 files) | tile the id space in exact ascending order — rg0 ends `000fd4a3`, rg1 begins `000fd4a4` | prunes to one row group; **3.5 s** |
| bridge (96 files/partition) | every row group spans the whole space — min `000000a3`, max `fffffdb1` | nothing prunes; **>4 min** |

Neither has a bloom filter. So the registry is a table and bridge files are not: same key type,
opposite physical layout. `bridge_for(provider, theme, feature_type[, release])` interpolates the
partition into the path, bounding the read by construction. The partition key is `provider=`
(`osm`, `esri`, ...) from 2026-08-19.0 and `dataset=` (`OpenStreetMap`, ...) before it; the macro
picks by release (`BRIDGE_PROVIDER_LAYOUT_RELEASE`). Even so it reads all 96 files —
`record_id` is partially clustered and prunes somewhat, so prefer the source-record→GERS-id
direction.

### Frozen schemas

`overture_schemas.json` at the repo root holds one base64 Arrow IPC schema per dataset, pinned to
a release. `src/schemas.ts` **imports** it (`with { type: "json" }`) rather than reading it from
disk, so it is a build-time constant: startup does no I/O at all, and the schemas bundle into the
Cloudflare Worker.

Regenerate with `make freeze-schemas` whenever you bump `DEFAULT_OVERTURE_RELEASE`. The dataset
list comes from `allDatasets()` in `src/overture.ts` — the single source of truth shared by the
catalog, the schema loader, and the freeze script, so a new dataset is added in one place. The script drives
DuckDB (`httpfs` + the community `nanoarrow` extension): it globs one parquet file per type, reads it with
`LIMIT 1`, and captures the schema message from `to_arrow_ipc`. Two details worth knowing:

- **`LIMIT 1`, not `LIMIT 0`** — `to_arrow_ipc` emits nothing at all for an empty result.
- Because the file path carries `theme=<t>/type=<ty>` segments, DuckDB's Hive-partition detection
  surfaces `theme` and `type` as two trailing VARCHAR columns. That is exactly what `read_parquet`
  produces at scan time on the client, and the catalog-declared shape **must** match it — otherwise
  the `column_ids` / `table_filters` indices FilterPushdown installs against the marker mis-resolve
  when the optimizer swaps in the native bind. A unit test pins the trailing-column order.

This DuckDB-based script replaces the Python worker's pyarrow footer read. The output was verified
field-for-field (including nested structs, lists, and maps) against the pyarrow-produced manifest for
all 15 types before the switch — the decoded schemas are identical.

### Geometry typing

The catalog declares `geometry` as `GEOMETRY('OGC:CRS84')`. The raw parquet type is WKB `BINARY`, so
`tagGeometryAsGeoArrow` tags the Arrow field with `ARROW:extension:name=geoarrow.wkb` (+
`{"crs":"OGC:CRS84"}`); the VGI extension's `ArrowSchemaToColumnList` → `ArrowSchemaToDuckDBTypes`
honors the extension metadata and resolves the column to the native `GEOMETRY` type. `GEOMETRY` is a
**core** DuckDB type as of 1.5, so this needs no spatial extension client-side and matches what
`read_parquet`'s native bind produces. On an older client it falls back to the raw WKB `BLOB`.

**Why the tag is required (not optional):** the native-delegation marker pins the column's logical
type to the *catalog-declared* type at bind time. Without the tag the declared type is `BLOB`, and
`read_parquet`'s scan-time `GEOMETRY` promotion never reaches the bound output — the optimizer swaps
`LogicalGet::returned_types` to the native types only *post-bind*, and since `GEOMETRY` is physically
a `BLOB` nothing errors, so you silently see `BLOB` even with spatial loaded.

The manifest itself stays **untagged** (the freeze script strips extension metadata; tagging is
applied at load), so changing the tagging never requires a re-freeze.

### Metadata tags

The catalog, every theme schema, and every Table carry a `tags` record surfaced to VGI-aware clients
(the Volcanos MCP server, the DuckDB UI, BI tools). All of it lives in `src/metadata.ts`:

- **`vgi.doc_md`** — long-form Markdown. Schemas/tables append `SESSION_MD` (bbox note + spatial
  note), so a client reading any one object learns both the bbox requirement and how to work with
  geometry.
- **`vgi.doc_llm`** — LLM-tuned description. Deliberately information-dense: they carry the **enum
  vocabularies** needed to write correct `WHERE` clauses (segment road `class`, building `subtype`,
  division `subtype`, water/land/land_use/infra subtypes), the **join keys**
  (`building_part.building_id` → `building.id`, `segment.connectors[].connector_id` → `connector.id`,
  `division_area.division_id` → `division.id`), and for `place` the note that categories are an
  **open** snake_case vocabulary (discover via `SELECT DISTINCT`, don't guess). Each ends with
  `LLM_FOOTER`.
- **`vgi.example_queries`** — JSON `[{description, sql}]`. **Every table example embeds the full
  four-corner bbox predicate** (via the shared `AMS_BBOX` — a small central-Amsterdam box) so
  examples run verbatim without hitting the required-filter `BinderException`. A unit test pins this.
- **`vgi.agent_test_tasks`** — the fixed suite `vgi-lint simulate` grades against.
- **`vgi.categories`** (schemas) / **`vgi.category`** (tables, macro) — the navigation registry
  vgi-lint's VGI41x rules require. Every declared category must have ≥1 member (VGI412), so `base`
  splits its six layers across three sections (`land`, `water`, `infrastructure`).

**When adding a theme/type**, add its `SCHEMA_TITLES`/`SCHEMA_KEYWORDS`/`SCHEMA_CATEGORIES` or
`TABLE_TITLES`/`TABLE_KEYWORDS`/`TABLE_CATEGORY` entry. The `required()` helper throws a pointed
error at catalog-build time if you miss one (the Python worker raised a `KeyError` here), and unit
tests cover it too.

### Metadata-quality gate (vgi-lint)

`.github/workflows/ci.yml` runs the [`vgi-lint-check`](https://github.com/Query-farm/vgi-lint-check)
linter against the live stdio worker and fails on any finding (`fail-on: info`). Locally:

```bash
make lint
# or, against a local linter checkout:
uvx --prerelease=allow --from ~/Development/vgi-lint-check vgi-lint \
  lint "bun run $PWD/src/bin/worker.ts" --fail-on info --execute --spatial
```

Repo-root `vgi-lint.toml` carries the config. It suppresses one structurally-inapplicable rule:
**VGI513** on `overture_read` (the rule wants a macro example fed a column/expression, but
`overture_read`'s args are Overture partition-name literals — you can't pass a column as a theme
name). The worker otherwise scores **100/100 with zero findings**.

### Generic macro

**`overture.main.overture_read(theme, feature_type[, release])`** reaches any theme/type or a
non-default release and **binds lazily**. It is the **escape hatch**: macros don't carry
`requiredFilters`, so this is the path for genuinely-needs-full-scan workflows.

```sql
SELECT * FROM overture.main.overture_read('buildings', 'building') WHERE bbox.xmin BETWEEN ...;
SELECT * FROM overture.main.overture_read('places', 'place', '2026-04-23.0');
```

The parameter is named `feature_type` (not `type`, which is a DuckDB keyword and won't parse as a
column reference inside the macro definition). The `release` default rides as a serialized one-row
Arrow batch in `parameterDefaultValues`.

### Release version

`DEFAULT_OVERTURE_RELEASE` (in `src/overture.ts`) is baked into every Table URL and the macro
default; the `OVERTURE_RELEASE` env var overrides it. Overture publishes monthly and retains only
~60 days of releases, so **bump `DEFAULT_OVERTURE_RELEASE` periodically** to avoid pointing at a
retired release, and re-run `make freeze-schemas`.

The resolved release is advertised as `resolved_data_version` from `attach()` and as the catalog's
`release` tag. `data_version_spec` stays **null** — it is a semver *range*, and an Overture release
is a date-stamped snapshot, not a semver version.

### Client requirements

The worker cannot set session state on the caller — document these for users:

- **`SET s3_region='us-west-2';`** once per session (public Overture bucket, anonymous read).
- **`parquet`** must be available for `read_parquet`. Haybarn statically links it; the DuckDB
  **`unittest`** binary does **not** auto-load extensions, so sqllogictests explicitly `LOAD parquet` /
  `LOAD httpfs` after installing the signed extensions.
- **Bbox is enforced.** Any scan that doesn't constrain all four bbox corners is rejected at bind
  time with a `BinderException`.

## ATTACH Syntax

The VGI extension auto-detects transport from the LOCATION value:

```sql
-- stdio: DuckDB spawns the worker as a subprocess
ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts');

-- HTTP: worker running as an HTTP server (local, Fly, or Cloudflare)
ATTACH 'overture' (TYPE vgi, LOCATION 'http://localhost:8000');
ATTACH 'overture' (TYPE vgi, LOCATION 'https://vgi-overture.fly.dev');
```

In sqllogictest files the LOCATION uses env substitution: `LOCATION '${VGI_OVERTURE_WORKER}'`.

## Testing

### Unit tests (`bun test`, no network)

`tests/catalog.test.ts` asserts the *shape* of the catalog — the theme→types map, that every Table's
columns came from the manifest, that geometry is geoarrow-tagged, that the Hive columns are last,
that every Table declares the four-corner bbox requirement, that `tableScanFunctionGet` returns the
right `read_parquet` result, that the `overture_read` macro signature and default release are
correct, that every example query carries all four bbox corners, and that the interface advertises
the release as `resolved_data_version` rather than a semver spec.

58 tests, ~150 ms. The frozen manifest is a build-time import, so this is offline by construction —
there is no S3 stub to install (the Python suite's `_load_schema_from_s3` monkeypatching and its
`TestImportDiscipline` no-side-effect contract have no analogue here, because there is no S3 path to
guard).

### SQL integration tests (sqllogictest, real S3)

`test/sql/*.test` run against the real Overture bucket via the DuckDB VGI extension. Gated by
`require-env VGI_OVERTURE_WORKER` (skipped when unset). The S3 tests use a tiny Amsterdam-centre
bbox to keep reads small. The runner is the DuckDB `unittest` binary built with the VGI extension at
`~/Development/vgi/build/release/test/unittest` (override `VGI_BUILD_DIR`).

| File | Covers |
|------|--------|
| `overture_catalog.test` | Schema/table counts, default schema (metadata only) |
| `overture_metadata.test` | Geometry binds as `GEOMETRY('OGC:CRS84')`, column comments, Hive column order |
| `overture_places.test` | Four-corner enforcement (3 negative cases) + a real S3 read |
| `overture_gers.test` | CNF filter enforcement, a real registry id lookup, bridge-is-not-a-table |
| `overture_read_macro.test` | The escape-hatch macro against S3 |

**Every file must explicitly `LOAD httpfs`, even the metadata-only ones.** The VGI *HTTP transport
itself* needs httpfs client-side, and the `unittest` binary doesn't auto-load extensions. Miss it and
`make test-http` **silently skips** the file rather than failing: DuckDB's sqllogictest runner
defaults `ignore_error_messages` to `{"HTTP", "Unable to connect"}` (see
`duckdb/test/sqlite/sqllogic_test_runner.hpp`), and the error text is "VGI HTTP transport requires the
httpfs extension" — which contains "HTTP". This is worth remembering: **a passing `make test-http` run
that reports "N skipped tests" is not a passing run.** To unmask, add
`set ignore_error_messages __never_matches__` above the `require-env` line and re-run.

The SQL files disable that broad ignore rule so a transport failure cannot masquerade as a skip.
stdio, Bun HTTP, local `wrangler dev`, and the deployed Cloudflare Worker are all green against the
current local extension. HTTP attach requires a worker runtime that advertises
`VGI-Accept-Max-Response-Bytes-Support: true` and routes on the `vgi.v2` protocol name (both arrived
with `vgi` 0.31+ / `vgi-rpc` 0.24+); `GET /health` reports the protocol name, so check it first if an
HTTP attach 404s. On edge deployments the response carries `x-vgi-content-encoding: gzip` with
no standard `content-encoding`, which prevents the edge from transforming it.

### Testing the Cloudflare Worker locally

```bash
printf 'VGI_SIGNING_KEY=dev\n' > .dev.vars     # gitignored
bunx wrangler dev --port 8799 --local
VGI_OVERTURE_WORKER="http://localhost:8799" \
  ~/Development/vgi/build/release/test/unittest --test-dir $PWD "test/sql/*"
```

Pick a port you aren't already using — `wrangler dev` defaults to 8787, and a second instance there
dies with "Address already in use" while `curl /health` happily answers from the *other* project's
worker. Check `server_id` in the `/health` JSON to confirm which worker you're talking to.

**Minimum versions matter here**, and the floors in `package.json` encode three separate Cloudflare
fixes. Do not relax them — each failure they prevent is hidden by the sqllogictest skip-masking above.

| Floor | Fixes |
|-------|-------|
| `vgi-rpc >= 0.19.1` | 0.19.0 compressed responses under the standard `Content-Encoding: gzip`; the Workers edge gzipped again under the same header, so clients decoded once and found compressed bytes instead of Arrow IPC. 0.19.1 moves the label to the custom `X-VGI-Content-Encoding`, which the edge leaves alone. |
| `vgi-rpc >= 0.19.2` | The HTTP exchange dispatcher read `process.env` bare; workerd has no `process`, so every table-in-out / blended row-transform call threw `ReferenceError`. (This worker uses neither, but the floor costs nothing.) |
| `vgi-rpc >= 0.19.3` | The **TypeScript client** counterpart to 0.19.1: `connect.ts`, `introspect.ts`, and `stream.ts` checked only `Content-Encoding` (and only for `zstd`), so a TS `VgiClient` against a workerd worker received a still-gzipped body and died in the Arrow reader. DuckDB always resolved the header pair correctly, so this never affected the SQL path. |
| `vgi >= 0.25.3` | Carries the matching vgi-rpc peer floor. |

## Differences from the Python worker

Behaviour is otherwise identical (same catalog name, schemas, tables, columns, comments, tags,
required filters, macro, and scan delegation). The intentional differences:

1. **No live S3 schema fallback.** The Python worker keeps `_load_schema_from_s3` (pyarrow) for a
   missing manifest or a release override. There is no pyarrow on Bun/workerd, and the manifest is a
   build-time import — a missing file fails the build, not runtime. If `OVERTURE_RELEASE` names a
   release the manifest isn't pinned to, `src/schemas.ts` serves the frozen column shapes against the
   requested release's URLs and warns loudly on stderr. That is safe in practice (Overture's shapes
   are stable across adjacent releases, and the extension validates the native bind name-by-name),
   but re-run `make freeze-schemas RELEASE=<X>` to make it exact.
2. **No deferred catalog initialization.** `ensure_catalog_initialized()` existed because building
   the Python catalog hit S3. Here `buildCatalog()` is pure and cheap, so `overtureCatalog` is a
   module-level constant.
3. **Sentry is not wired up.** The Python worker calls `sentry_sdk.init` when `SENTRY_DSN` is set.
   Add it to `src/bin/serve.ts` if you want it; `SENTRY_RELEASE` is already plumbed through the
   Dockerfile.
4. **Cloudflare Workers is a supported target** (`src/bin/cf.ts` + `wrangler.toml`), which the
   Python worker has no equivalent of. This worker suits the edge unusually well — it ships only
   metadata and touches no filesystem or network at runtime. **Deployed and verified** at
   <https://overture.vgi.query.farm> (Workers Custom Domain; the original
   <https://vgi-overture.rusty-bb6.workers.dev> still answers) (`make test-cf`), 34 ms cold start, 722 KB gzip.
5. **The freeze script uses DuckDB**, not pyarrow (see "Frozen schemas").

## Environment Variables

- `OVERTURE_RELEASE` — Overture release to bake into Tables / macros (default:
  `DEFAULT_OVERTURE_RELEASE`)
- `VGI_SIGNING_KEY` — stable key sealing state tokens (required for HTTP / Cloudflare)
- `VGI_HTTP_PORT` (default 8000), `VGI_HTTP_HOST`, `VGI_HTTP_PREFIX`, `VGI_HTTP_CORS_ORIGINS`,
  `VGI_TOKEN_TTL`
- `VGI_OVERTURE_GIT_COMMIT` — surfaced as the catalog's `implementation_version`
- `VGI_JWT_ISSUER` / `VGI_JWT_AUDIENCE` / `VGI_JWT_JWKS_URI` and `VGI_OAUTH_*` — optional auth
  (unset → open)

## DuckDB VGI Extension

The extension source lives at `~/Development/vgi/`. Relevant to this worker:

- `src/storage/vgi_table_entry.cpp` — `GetScanFunctionImpl` recognises SYSTEM_CATALOG functions in
  the scan result, eagerly binds them, and returns a `VgiNativeDelegationMarkerBindData` placeholder.
- `src/vgi_extension.cpp` — `VgiRequiredFiltersOptimizer` (post-optimize) detects the marker,
  enforces `required_filters`, then swaps the marker out for the bound native scan.

```bash
cd ~/Development/vgi && GEN=ninja make release   # build the extension
```
