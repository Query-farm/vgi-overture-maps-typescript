// Overture release constants and the theme/type hierarchy the catalog mirrors.
//
// Overture organises data as *themes*, each containing one or more feature
// *types*, laid out on S3 as `release/<v>/theme=<theme>/type=<type>/*`. The
// catalog mirrors that hierarchy: one schema per theme, one table per type.
// See https://docs.overturemaps.org/schema/

// The Overture release baked into every table URL and the macro default.
// Overture publishes monthly and retains only ~60 days of releases, so bump
// DEFAULT_OVERTURE_RELEASE periodically (or set OVERTURE_RELEASE) to avoid
// pointing at a retired release.
export const DEFAULT_OVERTURE_RELEASE = "2026-10-21.0";

// `process` doesn't exist on workerd (Cloudflare); read env defensively so the
// same module loads on Bun/Node and the edge alike.
const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

export const OVERTURE_RELEASE = env("OVERTURE_RELEASE") || DEFAULT_OVERTURE_RELEASE;

// Public, read-only Overture bucket (anonymous access; caller sets s3_region).
export const S3_RELEASE_BASE = "s3://overturemaps-us-west-2/release";

export const GIT_COMMIT = env("VGI_OVERTURE_GIT_COMMIT") || "unknown";

export const CATALOG_NAME = "overture";
export const DEFAULT_SCHEMA = "places";

/** S3 glob the client's read_parquet should hit for one Overture theme/type. */
export function parquetUrlFor(theme: string, featureType: string, release: string): string {
  return `${S3_RELEASE_BASE}/${release}/theme=${theme}/type=${featureType}/*`;
}

// Four-corner bbox enforcement: every Overture table declares these.
// requiredFilters is conjunctive normal form (an AND of OR-groups); all four
// corners are mandatory, so each is its own singleton group. The VGI extension's
// optimizer pass throws BinderException listing any unsatisfied group (with
// prefix-satisfaction — a filter on the parent `bbox` struct satisfies all four).
// Each path is its raw components (`["bbox", "xmin"]`), not a dotted string.
export const BBOX_REQUIRED_FILTERS: string[][][] = [
  [["bbox", "xmin"]],
  [["bbox", "xmax"]],
  [["bbox", "ymin"]],
  [["bbox", "ymax"]],
];

export const SCHEMA_COMMENTS: Record<string, string> = {
  addresses: "Address points (Overture Addresses theme, alpha).",
  base: "Base map layers: land, water, land cover/use, infrastructure, bathymetry.",
  buildings: "Building footprints and 3D building parts.",
  divisions: "Administrative divisions: points, areas, and boundaries.",
  places: "Points of interest (businesses, landmarks, services).",
  transportation: "Road/rail/water network segments and their connectors.",
};

/** One Overture feature type: table name, table comment, and geometry shape. */
export interface ThemeType {
  type: string;
  comment: string;
  geometry: string;
}

/** theme -> the feature types it contains. Insertion order drives schema order. */
export const THEME_TYPES: Record<string, ThemeType[]> = {
  addresses: [
    { type: "address", comment: "Individual address points with number, street, postcode, country.", geometry: "Point" },
  ],
  base: [
    { type: "bathymetry", comment: "Underwater depth contour polygons.", geometry: "Polygon" },
    { type: "infrastructure", comment: "Infrastructure features (bridges, towers, piers, etc.).", geometry: "Point, LineString, or Polygon" },
    { type: "land", comment: "Natural physical land features (peaks, forests, etc.).", geometry: "Point, LineString, or Polygon" },
    { type: "land_cover", comment: "Satellite-derived land cover polygons.", geometry: "Polygon" },
    { type: "land_use", comment: "Human land-use polygons (parks, residential, etc.).", geometry: "Polygon" },
    { type: "water", comment: "Oceans, lakes, rivers, and other water features.", geometry: "Point, LineString, or Polygon" },
  ],
  buildings: [
    { type: "building", comment: "Building footprints with height, class, and names.", geometry: "Polygon" },
    { type: "building_part", comment: "3D building parts referencing a parent building.", geometry: "Polygon" },
  ],
  divisions: [
    { type: "division", comment: "Administrative division points (countries, regions, localities).", geometry: "Point" },
    { type: "division_area", comment: "Administrative division polygons (country/region/county areas).", geometry: "Polygon" },
    { type: "division_boundary", comment: "Shared border line features between divisions.", geometry: "LineString" },
  ],
  places: [
    { type: "place", comment: "Points of interest with names, categories, addresses, and contacts.", geometry: "Point" },
  ],
  transportation: [
    { type: "segment", comment: "Road, rail, and water network segments (center-lines).", geometry: "LineString" },
    { type: "connector", comment: "Connection points joining transportation segments.", geometry: "Point" },
  ],
};

/** Flat `theme/type` lookup used to validate scan dispatch. */
export const THEME_TYPES_FLAT: ReadonlySet<string> = new Set(
  Object.entries(THEME_TYPES).flatMap(([theme, types]) => types.map((t) => `${theme}/${t.type}`)),
);

/** Every (theme, type) pair, in catalog order. */
export function allThemeTypes(): Array<{ theme: string } & ThemeType> {
  return Object.entries(THEME_TYPES).flatMap(([theme, types]) => types.map((t) => ({ theme, ...t })));
}

// ---------------------------------------------------------------------------
// GERS — the Global Entity Reference System datasets
//
// Overture publishes four top-level datasets, not one. Besides `release/`
// (the themed feature data above), the same bucket carries three GERS datasets
// that the themed tables' `theme=<t>/type=<ty>` layout does not describe:
//
//   registry/                  the ID lifecycle table — NOT release-versioned,
//                              one global table updated in place each release
//   changelog/<release>/       what changed between two releases,
//                              hive-partitioned theme=/type=/change_type=
//   bridgefiles/<release>/     GERS ID <-> source-record crosswalk,
//                              hive-partitioned provider=/theme=/type=
//                              (dataset=/theme=/type= before 2026-08-19.0)
//
// Worth knowing: `release/` retains only ~2 releases, while changelog and
// bridge files retain 17+. They are therefore the only way to reason about
// history whose underlying feature data has already been retired.
//
// See https://docs.overturemaps.org/gers/
// ---------------------------------------------------------------------------

export const GERS_SCHEMA = "gers";

const BUCKET = "s3://overturemaps-us-west-2";

/** The GERS registry is release-independent — one global table, updated in place. */
export const GERS_REGISTRY_URL = `${BUCKET}/registry/*`;

/** Per-release changelog glob. Hive keys `theme`, `type`, `change_type` are
 *  auto-detected by read_parquet and appended as columns. */
export function gersChangelogUrl(release: string): string {
  return `${BUCKET}/changelog/${release}/**/*.parquet`;
}

/**
 * Per-partition bridge-file glob.
 *
 * Bridge files are deliberately NOT exposed as a catalog table. A table's scan
 * URL is fixed at catalog-build time, so no WHERE clause can narrow it — and
 * `requiredFilters` only *rejects* queries, it cannot make one cheaper. Over the
 * whole release that is 2,112 files whose GERS ids are random UUIDs, so parquet
 * min/max statistics prune nothing and an `id` lookup reads every footer
 * (measured >5 min, and still 312 s with all three partition keys constrained,
 * because a `**` glob defeats Hive pruning).
 *
 * A macro interpolates its arguments into the path instead, yielding a
 * one-partition glob, so the read is bounded by construction rather than by a
 * filter the optimizer enforces after the fact.
 *
 * Be aware this is a floor, not a fix. Inspecting the footers explains why:
 * bridge row groups DO carry statistics, but for `id` they are useless — every
 * row group spans nearly the whole UUID space (min ~000000a3, max ~fffffdb1),
 * so none can ever be pruned, and at ~2.4M rows per row group across 96 files a
 * point lookup decompresses the entire partition. There is no bloom filter to
 * rescue it either.
 *
 * `record_id` is the better key: it is partially clustered (row group 0 ends at
 * w983688307 where row group 1 begins at w1253167544), so some pruning happens,
 * though overlapping ranges mean it is not a clean sort. Prefer the reverse
 * direction — source record to GERS id — when you have the choice.
 *
 * Contrast the registry, whose row groups tile the id space in exact ascending
 * order (rg0 ends 000fd4a3, rg1 begins 000fd4a4), so an id lookup prunes to one
 * row group and returns in seconds. That is why registry is a table and bridge
 * files are not: same key, opposite physical layout.
 */
export function gersBridgeUrl(provider: string, theme: string, featureType: string, release: string): string {
  return `${BUCKET}/bridgefiles/${release}/${bridgePartitionKey(release)}=${provider}/theme=${theme}/type=${featureType}/*`;
}

/**
 * First release whose bridge files are partitioned `provider=<short name>`
 * (`osm`, `esri`, `meta`, ...). Earlier releases use `dataset=<display name>`
 * (`OpenStreetMap`, `Esri Community Maps`, ...), and bridge files retain 17+
 * releases, so both layouts stay reachable. Release stamps are zero-padded
 * dates, so plain string comparison orders them.
 */
export const BRIDGE_PROVIDER_LAYOUT_RELEASE = "2026-08-19.0";

/** The top-level bridge-file partition key for `release`. */
export function bridgePartitionKey(release: string): "provider" | "dataset" {
  return release >= BRIDGE_PROVIDER_LAYOUT_RELEASE ? "provider" : "dataset";
}

/** Table names in the `gers` schema. Bridge files are a macro, not a table. */
export const GERS_TABLES = ["registry", "changelog"] as const;
export type GersTable = (typeof GERS_TABLES)[number];

/**
 * One scannable Overture dataset: the manifest key its frozen schema is stored
 * under, and the S3 glob the client's `read_parquet` should scan.
 *
 * This is the single source of truth shared by the catalog (scan delegation),
 * `src/schemas.ts` (frozen-schema lookup), and `scripts/freeze-schemas.ts`
 * (regeneration) — so a new dataset is added in exactly one place.
 */
export interface OvertureDataset {
  /** Manifest key, also `<schemaName>/<tableName>` in the catalog. */
  key: string;
  /** S3 glob for the client's read_parquet. */
  url: string;
  /** False for the registry, which is not release-versioned. */
  releaseScoped: boolean;
}

/** Every dataset the catalog serves, in catalog order. */
export function allDatasets(release: string): OvertureDataset[] {
  const themed = allThemeTypes().map((t) => ({
    key: `${t.theme}/${t.type}`,
    url: parquetUrlFor(t.theme, t.type, release),
    releaseScoped: true,
  }));
  return [
    ...themed,
    { key: `${GERS_SCHEMA}/registry`, url: GERS_REGISTRY_URL, releaseScoped: false },
    { key: `${GERS_SCHEMA}/changelog`, url: gersChangelogUrl(release), releaseScoped: true },
  ];
}

/** Resolve `<schema>/<table>` to its scan URL, or null when unknown. */
export function datasetUrl(schemaName: string, tableName: string, release: string): string | null {
  const key = `${schemaName.toLowerCase()}/${tableName.toLowerCase()}`;
  return allDatasets(release).find((d) => d.key === key)?.url ?? null;
}
