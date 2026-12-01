<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Query Overture Maps Buildings, Places & Roads with SQL in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-overture-maps-typescript/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-overture-maps-typescript/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-overture-maps-typescript/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-overture-maps-typescript?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/overture-maps/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-overture-maps-typescript</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

Query [Overture Maps](https://docs.overturemaps.org) — global open map data for buildings, places,
roads, administrative divisions, addresses, and base layers — as SQL tables in DuckDB.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/overture-maps/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'overture' AS overture (
  TYPE vgi,
  LOCATION 'https://overture.vgi.query.farm'
);

-- List the theme schemas
SELECT schema_name FROM duckdb_schemas() WHERE database_name = 'overture';

-- Is a stored GERS id still live, and when did it last change?
SELECT id, first_seen, last_seen, last_changed, path
FROM overture.gers.registry
WHERE id = 'fea28f69-7afa-460c-b270-61ef74cd340c';

-- Which source records back a given GERS id?
SELECT record_id, update_time
FROM overture.gers.bridge_for('osm', 'buildings', 'building')
WHERE id = '86a01290-39aa-4bfb-9574-f64e758462c3';
```

## Documentation

- **[Orchard: Query Overture Maps Buildings, Places & Roads with SQL](https://query.farm/products/orchard/connectors/overture-maps/)**: every function and table, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/overture-maps/#catalog): the full list of functions and tables with their arguments and columns.
- [Executed notebooks](notebooks/README.md): worked analyses using the published worker.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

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

## License

MIT, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
