# Overture place-selection notebook

[01 · A confidence cutoff changes the place population](01_confidence_changes_the_place_population.ipynb) fixes an Amsterdam rectangle and Overture release, then compares geographic coverage, category counts and operating-status availability under confidence thresholds 0.50 and 0.90. Confidence describes existence evidence; it is not a business rating, current open-status claim or calibrated probability guarantee.

## Install and run independently

Requires Python 3.13–3.14, [uv](https://docs.astral.sh/uv/), Git and **Bun 1.3+** (tested 1.3.14), plus internet for initial package, Git and extension downloads. Replay data reads use a loopback HTTP server; no remote map data is needed after setup.

```sh
cd notebooks
uv sync --locked
uv run --locked python execute.py
uv run --locked python -m ipykernel install --user --name vgi-overture-maps-notebooks --display-name 'Python (vgi-overture-maps notebooks)'
```

Choose that kernel and Restart Kernel → Run All. The runner supplies a fresh temporary kernel and uses this directory as cwd. This whole directory can be copied away from the worker checkout.

The literal ATTACH uses `bun run github_worker.ts Query-farm/vgi-overture-maps-typescript d23d65e422d2b93a7faa264c718691520a05bd23 src/bin/worker.ts`. No published binary release or npm package is claimed. The companion fetches and verifies the full immutable Git revision, installs its frozen Bun lock and caches by repository/revision/Bun version under `${XDG_CACHE_HOME:-~/.cache}/vgi-notebook-workers`. A bounded lock serializes setup; atomic publication and a verified ready marker protect cache reuse. Setup messages go to stderr, preserving Arrow stdout; CLI arguments pass through. No worker source is patched or discovered locally. Haybarn is locked to **2.0.0rc11**. Revalidate all modes and the experiment before changing pins.

## Experiment and live read

```sh
uv run --locked python execute.py --parameters '{"MIN_CONFIDENCE":0.90}' --output-dir validation/confidence-90
uv run --locked python execute.py --parameters '{"DATA_MODE":"live"}' --output-dir validation/live
```

Default replay uses 0.50; a finite threshold from 0 through 1 is accepted and comparison is inclusive. The fixed WGS84 bounds are west/east **4.89/4.90** and south/north **52.370/52.375**, inclusive on all four bbox corners. The notebook fixes `OVERTURE_RELEASE=2026-10-21.0` before startup and restores the previous environment value afterwards. Live reads the same release/window, not the latest release, and has no fixture fallback. Old feature releases can be retired; a future live run can legitimately fail while replay remains usable. Changing releases can require a worker with a matching frozen schema.

Overrides require separate output destinations and unknown names fail. Defaults are atomically replaced only after success. Experiment copies include fixtures and licensing, launcher, S3 helper, branding, documentation, runner and lock. Request audits, charts, validation copies and runtime caches are ignored; the main notebook contains executed outputs.

## Actual bounded extraction and native delegation

The real catalog query in `fixtures/manifest.json` ran against public S3 from **2026-11-14 09:04:51 through 09:04:55 UTC**. It returned **2,265 unique GERS IDs**, retained every column and used no LIMIT or confidence filter. The result was sorted by ID and reserialized to **287,170-byte ZSTD Parquet**. This is an explicitly bounded materialized subset, **not an original upstream Parquet file or a complete release**. No feature values were invented. The manifest records the exact SQL, release, rectangle, capture interval, source glob, row count and SHA-256.

The unchanged TypeScript worker supplies metadata and delegates the actual scan to the client engine's native `read_parquet`. `recorded_s3.py` verifies the fixture hash, advertises exactly one object under the exact places/release prefix, and serves ListObjectsV2, HEAD and byte ranges. Other objects or prefixes fail without forwarding. Replay sets the in-memory engine's S3 endpoint to loopback; live explicitly selects the public regional endpoint. Both execute the same visible catalog-table query. The notebook compares every returned field to the local saved subset and checks the catalog's required-filter rejection against replay. It records each actual local request and bytes served; those are replay transport measurements, not estimates of the upstream capture's cost.

All four bbox predicates remain visible and enforced. They permit spatial pruning, but do not establish a hard network-byte budget: S3 listings, Parquet footers and matching row groups can be read. A SQL LIMIT only limits returned rows. Retrieval is materialized once; confidence selection and charts are local. Live S3 requests/bytes are not instrumented. The map uses lon/lat axes with a local cosine aspect correction and no downloaded basemap. Co-located places can overlap; this is not a density estimate.

## Attribution and data licenses

**Overture Maps Foundation, overturemaps.org; accessed 2026-11-14.** See [places documentation](https://docs.overturemaps.org/guides/places/) and [attribution/licensing](https://docs.overturemaps.org/attribution/). Source records in this subset name AllThePlaces, BrightQuery, Foursquare, Microsoft, OpenTravel, Overture, PinMeTo, Uberall and Meta; multiple sources may contribute to one place. Their recorded `sources` structures are preserved.

The places theme includes CDLA Permissive 2.0, Apache 2.0 and CC0 source data. This directory includes [CDLA Permissive 2.0](fixtures/LICENSE-CDLA-Permissive-2.0.txt), [Apache 2.0](fixtures/LICENSE-Apache-2.0.txt), and the full [Foursquare notice](fixtures/NOTICE-Foursquare.txt), with a notice of this geographic subset and Parquet reserialization. Overture's attribution page credits Foursquare Labs, Inc. (2024); the linked current Foursquare notice carries © 2026 Foursquare Labs, Inc. The worker's MIT code license is separate from map-data licensing. AllThePlaces data is [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

## Interpretation and validation limits

Overture describes confidence as an existence signal built from multiple provider signals, not calibrated for strict comparisons across providers. It does not establish current operating status, eliminate duplicates or guarantee completeness. Unknown confidence is excluded from threshold selection and counted separately. Unknown operating status remains unknown. Category groups are fixed from the full bounded population; selected and omitted totals reconcile to it.

Required source checks passed for typechecking, 58 Bun tests, 57 SQL assertions each over stdio and HTTP, and a Cloudflare **dry-run build only**. The unchanged source metadata gate fails under vgi-lint 2.5.0 with three baseline warnings: VGI147 for `Building Parts (3D)` and `Places (Points of Interest)`, and VGI148 for a missing catalog subtitle. It reports 98/100, zero errors and three warnings; behavioral verification ran, but the configured fail-on-info gate fails. Worker metadata and root dependencies remain untouched. Notebook execution and invariant checks are separate and pass.

[Notebook standard](STANDARD.md) · [Query.Farm](https://query.farm/) · [VGI](https://query.farm/vgi/)
