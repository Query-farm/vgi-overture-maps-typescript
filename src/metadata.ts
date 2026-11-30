// Rich catalog metadata — tags surfaced to VGI-aware clients (the Volcanos MCP
// server, the DuckDB UI, BI tools, ...) on the catalog, each schema, and each
// table. Canonical vgi-lint tag keys:
//
//   vgi.doc_md           — long-form Markdown description
//   vgi.doc_llm          — terse description tuned for LLM consumption
//   vgi.example_queries  — JSON [{"description", "sql"}] of runnable examples
//   vgi.title            — human display name
//   vgi.keywords         — JSON array of search terms / synonyms
//   vgi.categories       — per-schema navigation registry
//   vgi.category         — the section a table/macro belongs to
//   domain / category    — classifying tags for faceting (a small, reused vocab)
//
// plus catalog-level attribution/provenance/support tags (vgi.author,
// vgi.copyright, vgi.license, vgi.support_*).

import { OVERTURE_RELEASE } from "./overture.js";

// Every object in this worker is geospatial open map data — one reused
// classifying value keeps faceting tidy (vgi-lint VGI132 flags a
// unique-per-object classifier as useless). The per-theme `category` adds a
// second, small-vocabulary facet.
const DOMAIN = "geospatial";

/** Encode (description, sql) pairs as the JSON string `vgi.example_queries` expects. */
function exampleQueries(...queries: Array<[string, string]>): string {
  return JSON.stringify(
    queries.map(([description, sql]) => ({ description, sql })),
  );
}

/** Encode search keywords as the JSON-array string `vgi.keywords` requires
 *  (vgi-lint VGI138 rejects a comma-separated string). */
function keywords(...terms: string[]): string {
  return JSON.stringify(terms);
}

/**
 * The four-corner bbox predicate for an example query. Every Overture table
 * rejects scans that don't constrain all four bbox corners, so each example
 * MUST carry the full four-corner conjunction; this builds it (and doubles as a
 * worked example of the required filter).
 */
function bbox(xmin: number, xmax: number, ymin: number, ymax: number): string {
  return (
    `bbox.xmin BETWEEN ${xmin} AND ${xmax} AND bbox.xmax BETWEEN ${xmin} AND ${xmax} ` +
    `AND bbox.ymin BETWEEN ${ymin} AND ${ymax} AND bbox.ymax BETWEEN ${ymin} AND ${ymax}`
  );
}

// A small (~2 x 2.2 km) central-Amsterdam bbox (Centrum, canal ring) reused by
// most table example queries. Kept small so each example's geometry read stays
// light, but wide enough that dense urban layers (places, buildings, segments,
// water/canals, neighborhood divisions) return rows — vgi-lint VGI902 flags
// examples that return zero. The dominant cost for the largest layers
// (`building`, `segment`) is reading every file's footer in the theme/type
// glob, which the bbox can't reduce.
export const AMS_BBOX = bbox(4.88, 4.91, 52.36, 52.38);

// Some Overture layers have no features in central Amsterdam, so their examples
// use a region that actually carries data (still small, four-corner-filtered):
//   - land_cover: satellite tiles only over rural/natural land (Waterland,
//     north of Amsterdam).
//   - division_boundary: shared border lines run between divisions, so a box
//     must span more than one (a wider Noord-Holland box).
//   - bathymetry: deep-ocean depth contours only — a mid-Atlantic box.
const RURAL_NL_BBOX = bbox(4.95, 5.05, 52.42, 52.5);
const NOORD_HOLLAND_BBOX = bbox(4.7, 5.2, 52.2, 52.6);
const ATLANTIC_BBOX = bbox(-26, -23, 13, 16);

// Session contract reused across descriptions, so a client reading any single
// object learns the two things it must know: the mandatory bbox filter, and how
// to work with the geometry column.
const BBOX_NOTE_MD =
  "Every table requires `WHERE` predicates on all four bbox corners " +
  "(`bbox.xmin`, `bbox.xmax`, `bbox.ymin`, `bbox.ymax`); un-filtered scans are " +
  "rejected at bind time so you never drag the whole bucket over the network. " +
  "Use `overture.main.overture_read(theme, type)` as the escape hatch for " +
  "genuine full scans. Run `SET s3_region='us-west-2';` once per session.";

const SPATIAL_NOTE_MD =
  "`geometry` is typed `GEOMETRY('OGC:CRS84')` (lon/lat WKB under the hood). " +
  "`bbox` filtering needs no extension, but to *operate* on geometry run " +
  "`LOAD spatial; SET geometry_always_xy = true;` once per session so " +
  "spheroid calculations use Overture's longitude/latitude order. Then use DuckDB spatial functions: " +
  "`ST_Simplify(geometry, 0.0001)` to drop vertices before rendering/export " +
  "(tolerance is in degrees ~ 11 m at the equator), `ST_Area(geometry)` / " +
  "`ST_Length(geometry)` / `ST_Centroid(geometry)`, and " +
  "`ST_AsGeoJSON(geometry)` / `ST_AsText(geometry)` to export. On a client " +
  "without the core `GEOMETRY` type the column arrives as WKB `BLOB` — wrap it " +
  "in `ST_GeomFromWKB(geometry)` first. Nested columns use dot access, e.g. " +
  "`names.primary`, `bbox.xmin`.";

const BBOX_NOTE_LLM =
  "All tables REQUIRE WHERE filters on bbox.xmin, bbox.xmax, bbox.ymin, bbox.ymax " +
  "(reject otherwise). Set s3_region='us-west-2' once per session. Reads run on " +
  "the client's DuckDB via read_parquet; the worker ships only metadata.";

const SPATIAL_NOTE_LLM =
  "geometry is GEOMETRY('OGC:CRS84'); dot-access nested cols (names.primary, " +
  "bbox.xmin). For geometry ops run LOAD spatial; SET geometry_always_xy = true; " +
  "for longitude/latitude order, then ST_Simplify(geometry,tol) " +
  "to reduce vertices, ST_Area/ST_Length/ST_Centroid, ST_AsGeoJSON/ST_AsText to " +
  "export (wrap in ST_GeomFromWKB(geometry) first if it came back as `BLOB`).";

/** Compact footer appended to every schema/table doc_llm. */
const LLM_FOOTER = `${BBOX_NOTE_LLM} ${SPATIAL_NOTE_LLM}`;
/** Full session contract (bbox + geometry) for schema/catalog/table markdown. */
const SESSION_MD = `${BBOX_NOTE_MD}\n\n${SPATIAL_NOTE_MD}`;

/**
 * The four-corner AMS_BBOX predicate qualified for a table `alias`. Every
 * Overture scan must constrain all four bbox corners, so each side of a join
 * needs its own predicate.
 */
function bboxAlias(alias: string): string {
  return (
    `${alias}.bbox.xmin BETWEEN 4.88 AND 4.91 AND ${alias}.bbox.xmax BETWEEN 4.88 AND 4.91 ` +
    `AND ${alias}.bbox.ymin BETWEEN 52.36 AND 52.38 AND ${alias}.bbox.ymax BETWEEN 52.36 AND 52.38`
  );
}

// Shared prompt fragments for the agent-test tasks below: the mandatory
// four-corner bbox rule and the central-Amsterdam box coordinates.
const FOUR =
  "Overture tables require a four-corner bounding-box filter — constrain bbox.xmin, bbox.xmax, " +
  "bbox.ymin, and bbox.ymax on every table you scan. ";
const BOX = "longitude 4.88 to 4.91, latitude 52.36 to 52.38";

// ---------------------------------------------------------------------------
// Fixed agent-suitability suite run by `vgi-lint simulate`. Only each task's
// `name` and `prompt` are published to the simulated analyst. Reference SQL is
// supplied privately from vgi-agent-tests.yaml.
// Every task reuses the catalog's central-Amsterdam bbox and the mandatory
// four-corner filter, and names its output columns (grading is strict on
// names/values/order).
//
// The suite mixes single-table smoke tests with two cross-theme
// spatial-containment joins (places/addresses against named division_area
// polygons via ST_Contains) — the worker's headline capability — so a pass
// means an agent can compose a spatial join, not just filter one table. The
// join tasks are scoped to a named neighborhood so the answer is unambiguous
// (open-ended "which neighborhood has the most" has defensible
// bbox-overlap-vs-containment readings and is unsuitable for strict grading).
// Because the join tasks require real schema discovery, run them with
// `--attempts 2` to absorb occasional actor non-determinism.
// ---------------------------------------------------------------------------
const AGENT_TEST_CASES = [
  {
    name: "food_poi_count",
    prompt:
      "Using the semantic model, answer this question. Overture tables require a " +
      "four-corner bounding-box filter — constrain all of " +
      "bbox.xmin, bbox.xmax, bbox.ymin, and bbox.ymax. Within the central-Amsterdam " +
      "canal-ring box used throughout this catalog's examples (longitude 4.88 to 4.91 " +
      "and latitude 52.36 to 52.38), how many confident food places are there? Count " +
      "places whose primary category is 'restaurant' or 'cafe' with confidence of at " +
      "least 0.5. Return a single row with one column named n_food_pois.",
    reference_sql:
      "SELECT count(*) AS n_food_pois FROM overture.places.place " +
      "WHERE basic_category IN ('restaurant','cafe') AND confidence >= 0.5 " +
      `AND ${AMS_BBOX}`,
  },
  {
    name: "top_place_category",
    prompt:
      "Using the semantic model, answer this question. Overture tables require a " +
      "four-corner bounding-box filter (constrain bbox.xmin, " +
      "bbox.xmax, bbox.ymin, and bbox.ymax). Within the central-Amsterdam box " +
      "(longitude 4.88 to 4.91, latitude 52.36 to 52.38), which primary place category " +
      "is most common among confident places (confidence at least 0.5)? Return one row " +
      "with a column named category and a column named n_places, for the single most " +
      "common category; break ties by category name ascending.",
    reference_sql:
      "SELECT basic_category AS category, count(*) AS n_places " +
      "FROM overture.places.place WHERE confidence >= 0.5 " +
      `AND ${AMS_BBOX} GROUP BY category ORDER BY n_places DESC, category LIMIT 1`,
  },
  {
    name: "restaurants_in_chinatown",
    prompt:
      "Overture tables require a four-corner bounding-box filter — constrain bbox.xmin, " +
      "bbox.xmax, bbox.ymin, and bbox.ymax on every table you scan. Within the " +
      "central-Amsterdam box (longitude 4.88 to 4.91, latitude 52.36 to 52.38), how many " +
      "confident restaurants are located inside Amsterdam's Chinatown neighborhood? A " +
      "restaurant is a place whose primary category is 'restaurant' with confidence at " +
      "least 0.5; the Chinatown neighborhood is the division_area with subtype " +
      "'neighborhood' whose primary name is 'Chinatown'; a restaurant is inside it when " +
      "Chinatown's polygon spatially contains the restaurant's point. Return a single " +
      "row with one column named n_restaurants.",
    reference_sql:
      "SELECT count(*) AS n_restaurants FROM overture.divisions.division_area da " +
      "JOIN overture.places.place p ON ST_Contains(da.geometry, p.geometry) " +
      "WHERE da.subtype = 'neighborhood' AND da.names.primary = 'Chinatown' " +
      `AND ${bboxAlias("da")} AND p.basic_category = 'restaurant' ` +
      `AND p.confidence >= 0.5 AND ${bboxAlias("p")}`,
  },
  {
    name: "addresses_in_chinatown",
    prompt:
      "Overture tables require a four-corner bounding-box filter — constrain bbox.xmin, " +
      "bbox.xmax, bbox.ymin, and bbox.ymax on every table you scan. Within the " +
      "central-Amsterdam box (longitude 4.88 to 4.91, latitude 52.36 to 52.38), how many " +
      "address points fall inside Amsterdam's Chinatown neighborhood? The Chinatown " +
      "neighborhood is the division_area with subtype 'neighborhood' whose primary name " +
      "is 'Chinatown'; an address is inside it when Chinatown's polygon spatially " +
      "contains the address point. Return a single row with one column named n_addresses.",
    reference_sql:
      "SELECT count(*) AS n_addresses FROM overture.divisions.division_area da " +
      "JOIN overture.addresses.address a ON ST_Contains(da.geometry, a.geometry) " +
      "WHERE da.subtype = 'neighborhood' AND da.names.primary = 'Chinatown' " +
      `AND ${bboxAlias("da")} AND ${bboxAlias("a")}`,
  },
  // --- theme-coverage smoke counts (one per dense central-Amsterdam theme,
  //     plus the overture_read escape hatch). Data-sparse themes that have no
  //     features in this bbox (land_cover, bathymetry, division_boundary) are
  //     covered separately below with a region that carries data.
  //     buildings/transportation scan geometry and are cold-slow (~10-30s), so
  //     run this suite with --query-timeout 60.
  {
    name: "overture_read_places_count",
    prompt:
      FOUR +
      "Using the generic overture_read escape-hatch reader for theme 'places' " +
      "and feature type 'place', how many place features fall in the central-Amsterdam " +
      `box (${BOX})? Return a single row with one column named n.`,
    reference_sql:
      "SELECT count(*) AS n FROM overture.main.overture_read('places', 'place') " +
      `WHERE ${AMS_BBOX}`,
  },
  {
    name: "division_points_count",
    prompt:
      "Using the semantic model, answer this question. " +
      FOUR +
      "How many administrative division points (overture.divisions.division) " +
      `fall in the central-Amsterdam box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.divisions.division WHERE ${AMS_BBOX}`,
  },
  {
    name: "road_connectors_count",
    prompt:
      FOUR +
      "How many transportation connectors (overture.transportation.connector) " +
      `fall in the central-Amsterdam box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.transportation.connector WHERE ${AMS_BBOX}`,
  },
  {
    name: "water_features_count",
    prompt:
      FOUR +
      "How many water features (overture.base.water — Amsterdam's canals and " +
      `waterways) fall in the central-Amsterdam box (${BOX})? Return a single row with ` +
      "one column named n.",
    reference_sql: `SELECT count(*) AS n FROM overture.base.water WHERE ${AMS_BBOX}`,
  },
  {
    name: "infrastructure_count",
    prompt:
      FOUR +
      "How many infrastructure features (overture.base.infrastructure) fall in " +
      `the central-Amsterdam box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.base.infrastructure WHERE ${AMS_BBOX}`,
  },
  {
    name: "road_segments_count",
    prompt:
      FOUR +
      "How many transportation segments (overture.transportation.segment — road " +
      `and path geometry) fall in the central-Amsterdam box (${BOX})? Return a single ` +
      "row with one column named n.",
    reference_sql: `SELECT count(*) AS n FROM overture.transportation.segment WHERE ${AMS_BBOX}`,
  },
  {
    name: "buildings_count",
    prompt:
      "Using the semantic model, answer this question. " +
      FOUR +
      "How many buildings (overture.buildings.building) fall in the " +
      `central-Amsterdam box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.buildings.building WHERE ${AMS_BBOX}`,
  },
  {
    name: "land_features_count",
    prompt:
      FOUR +
      "How many land features (overture.base.land) fall in the central-Amsterdam " +
      `box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.base.land WHERE ${AMS_BBOX}`,
  },
  {
    name: "land_use_count",
    prompt:
      FOUR +
      "How many land-use features (overture.base.land_use) fall in the " +
      `central-Amsterdam box (${BOX})? Return a single row with one column named n.`,
    reference_sql: `SELECT count(*) AS n FROM overture.base.land_use WHERE ${AMS_BBOX}`,
  },
  {
    name: "building_parts_count",
    prompt:
      FOUR +
      "How many building parts (overture.buildings.building_part) fall in the " +
      `central-Amsterdam box (${BOX})? Require each of bbox.xmin, bbox.xmax, bbox.ymin, ` +
      "and bbox.ymax to be BETWEEN the corresponding stated longitude or latitude bounds. " +
      "Return a single row with one column named n.",
    reference_sql: `SELECT count(*) AS n FROM overture.buildings.building_part WHERE ${AMS_BBOX}`,
  },
  // The last three themes carry no features in central Amsterdam, so each uses
  // the region the catalog's own examples use (mirroring the doc rationale).
  {
    name: "land_cover_count",
    prompt:
      FOUR +
      "Land-cover satellite tiles cover rural/natural land, not the city centre, " +
      "so use the Waterland box north of Amsterdam: longitude 4.95 to 5.05, latitude " +
      "52.42 to 52.50. How many land_cover features (overture.base.land_cover) fall in " +
      "it? Return a single row with one column named n.",
    reference_sql: `SELECT count(*) AS n FROM overture.base.land_cover WHERE ${RURAL_NL_BBOX}`,
  },
  {
    name: "division_boundaries_count",
    prompt:
      FOUR +
      "Division boundaries are shared border lines that run between divisions, so " +
      "a box must span more than one — use the wider Noord-Holland box: longitude 4.7 to " +
      "5.2, latitude 52.2 to 52.6. How many division_boundary features " +
      "(overture.divisions.division_boundary) fall in it? Return a single row with one " +
      "column named n. Require each bbox corner to be BETWEEN the corresponding stated " +
      "longitude or latitude bounds.",
    reference_sql: `SELECT count(*) AS n FROM overture.divisions.division_boundary WHERE ${NOORD_HOLLAND_BBOX}`,
  },
  {
    name: "gers_id_lifecycle",
    prompt:
      "Using the semantic model, query the GERS registry, which records every stable " +
      "Overture entity id ever published. For the " +
      "id 'fea28f69-7afa-460c-b270-61ef74cd340c', in which release did it first appear and " +
      "in which release was it last seen? Return a single row with columns named " +
      "first_seen and last_seen.",
    reference_sql:
      "SELECT first_seen, last_seen FROM overture.gers.registry " +
      "WHERE id = 'fea28f69-7afa-460c-b270-61ef74cd340c'",
  },
  {
    name: "gers_changelog_added_places",
    prompt:
      "Using the semantic model, answer this question. " +
      FOUR +
      "Using the GERS changelog, how many place features were added in this release " +
      `within the central-Amsterdam box (${BOX})? Return a single row with one column ` +
      "named n_added.",
    reference_sql:
      "SELECT count(*) AS n_added FROM overture.gers.changelog " +
      `WHERE change_type = 'added' AND theme = 'places' AND ${AMS_BBOX}`,
  },
  {
    name: "gers_changelog_older_release",
    prompt:
      "The GERS changelog retains more history than the feature releases do. Using the " +
      "changelog for release '2026-06-17.0', how many division features were removed? " +
      "Return a single row with one column named n_removed.",
    reference_sql:
      "SELECT count(*) AS n_removed FROM overture.gers.changelog_at('2026-06-17.0') " +
      "WHERE theme = 'divisions' AND change_type = 'removed'",
  },
  {
    name: "gers_bridge_partition",
    prompt:
      "Bridge files map a GERS id back to the source record it came from, one " +
      "provider/theme/type partition at a time. Does the OpenStreetMap ('osm') partition for " +
      "theme 'buildings' and feature type 'building' contain any rows? Return a single " +
      "row with one boolean column named has_rows.",
    reference_sql:
      "SELECT count(*) > 0 AS has_rows FROM (SELECT id FROM " +
      "overture.gers.bridge_for('osm', 'buildings', 'building') LIMIT 1)",
  },
  {
    name: "bathymetry_count",
    prompt:
      FOUR +
      "Bathymetry is deep-ocean depth contours only, so use a mid-Atlantic box: " +
      "longitude -26 to -23, latitude 13 to 16. How many bathymetry features " +
      "(overture.base.bathymetry) fall in it? Return a single row with one column named n.",
    reference_sql: `SELECT count(*) AS n FROM overture.base.bathymetry WHERE ${ATLANTIC_BBOX}`,
  },
];

// Only prompts are published through catalog metadata. Deterministic reference
// SQL and semantic-tool requirements are supplied by vgi-agent-tests.yaml.
const AGENT_TEST_TASKS = JSON.stringify(
  AGENT_TEST_CASES.map(({ name, prompt }) => ({ name, prompt })),
);

// ---------------------------------------------------------------------------
// Catalog tags
// ---------------------------------------------------------------------------

export const CATALOG_TAGS: Record<string, string> = {
  source: "Overture Maps Foundation",
  homepage: "https://docs.overturemaps.org",
  storage:
    "GeoParquet on public S3 (s3://overturemaps-us-west-2, region us-west-2)",
  // Attribution / provenance / support (vgi-lint VGI160, VGI004, VGI009).
  "vgi.title": "Overture Maps",
  "vgi.subtitle": "Explore buildings, places, roads, and administrative boundaries within any region.",
  "vgi.author": "Query Farm LLC (https://query.farm)",
  "vgi.copyright":
    "Map data © Overture Maps Foundation; worker © Query Farm LLC",
  // Overture's themes ship under multiple open licenses (CDLA-Permissive 2.0
  // for most, ODbL for transportation); no single SPDX id fits, so use a
  // LicenseRef (vgi-lint VGI013 accepts LicenseRef-… for custom/multi).
  "vgi.license": "LicenseRef-Overture-Per-Theme-CDLA-2.0-AND-ODbL",
  "vgi.support_contact":
    "https://github.com/Query-farm/vgi-overture-maps-typescript/issues",
  "vgi.support_policy_url":
    "https://github.com/Query-farm/vgi-overture-maps-typescript/issues",
  // Discoverability classifiers + search terms (vgi-lint VGI123/VGI126).
  domain: DOMAIN,
  category: "maps",
  "vgi.keywords": keywords(
    "overture",
    "maps",
    "geospatial",
    "geoparquet",
    "places",
    "buildings",
    "transportation",
    "administrative divisions",
    "addresses",
    "openstreetmap",
  ),
  // Exercise native scan delegation with a bounded public-data query.
  // No credentials or spatial extension are needed.
  "vgi.executable_examples": JSON.stringify([
    {
      description: "Read one place in central Amsterdam",
      sql:
        "SELECT id, names.primary AS name FROM overture.places.place " +
        `WHERE ${AMS_BBOX} LIMIT 1`,
    },
  ]),
  "vgi.doc_md":
    "# Overture Maps\n\n" +
    "Global open map data from the [Overture Maps Foundation]" +
    "(https://docs.overturemaps.org) — addresses, base layers, buildings, " +
    "administrative divisions, places, and transportation — exposed as SQL " +
    "tables grouped by theme.\n\n" +
    "The worker proxies **no data**: each table delegates its scan to your " +
    "own DuckDB's `read_parquet` against Overture's public GeoParquet on S3, " +
    "so spatial `bbox` predicates prune row groups natively.\n\n" +
    SESSION_MD,
  "vgi.doc_llm":
    "Overture Maps open geodata as SQL tables, one schema per theme " +
    "(addresses, base, buildings, divisions, places, transportation) plus a " +
    "`main` schema holding the overture_read() macro. Reference tables as " +
    "overture.<theme>.<type>, e.g. overture.places.place. " +
    LLM_FOOTER,
  "vgi.example_queries": exampleQueries(
    [
      "List the theme schemas",
      "SELECT schema_name FROM duckdb_schemas() WHERE database_name = 'overture'",
    ],
    [
      "Places in central Amsterdam",
      "SELECT id, names.primary AS name, basic_category AS category " +
        `FROM overture.places.place WHERE ${AMS_BBOX} LIMIT 20`,
    ],
    [
      "Tallest buildings in a small central-Amsterdam bbox",
      "SELECT names.primary AS name, height " +
        "FROM overture.buildings.building " +
        `WHERE ${AMS_BBOX} AND height IS NOT NULL ` +
        "ORDER BY height DESC LIMIT 10",
    ],
    [
      "Export simplified neighborhood polygons as GeoJSON (run LOAD spatial; first)",
      "SELECT names.primary AS name, " +
        "ST_AsGeoJSON(ST_Simplify(geometry, 0.0005)) AS geojson " +
        `FROM overture.divisions.division_area WHERE ${AMS_BBOX} ` +
        "AND subtype = 'neighborhood'",
    ],
  ),
  "vgi.agent_test_tasks": AGENT_TEST_TASKS,
};

// ---------------------------------------------------------------------------
// Per-theme schema tags. The doc_llm packs the enum vocabularies and join keys
// an LLM needs to write correct SQL.
// ---------------------------------------------------------------------------

export const SCHEMA_TAGS: Record<string, Record<string, string>> = {
  addresses: {
    theme: "addresses",
    geometry: "Point",
    "vgi.doc_md":
      "## Addresses\n\nIndividual address points (house number, street, " +
      "postcode, country). Overture's Addresses theme.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture addresses theme: one table, address (Point). Columns: number, " +
      "street, unit, postcode, postal_city, country (ISO-2), address_levels[] " +
      "(admin areas, largest-to-smallest). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Addresses on a street in central Amsterdam",
      "SELECT number, street, postcode, postal_city " +
        `FROM overture.addresses.address WHERE ${AMS_BBOX} LIMIT 50`,
    ]),
  },
  base: {
    theme: "base",
    geometry: "Point, LineString, or Polygon (per type)",
    "vgi.doc_md":
      "## Base\n\nBackground basemap layers for the physical and human " +
      "landscape: terrain and bathymetric depth, natural land and " +
      "satellite-derived land cover, land use, water bodies, and man-made " +
      "infrastructure. Mostly derived from OSM and satellite imagery; rows " +
      "carry OSM pass-through (`source_tags`, `wikidata`) where available.\n\n" +
      "Every row is classified twice — a coarse `subtype` enum plus a finer " +
      "`class` — and the vocabularies are per-layer, so a `subtype` value does " +
      "not mean the same thing (or exist at all) in a sibling layer. Geometry " +
      "type varies within the theme as well: the satellite-derived cover, " +
      "human land-use, and depth-contour layers are polygons, while natural " +
      "land, water, and infrastructure mix points, lines, and polygons in one " +
      "table — so guard an area or length calculation with a " +
      "`ST_GeometryType(geometry)` filter instead of assuming polygons. Note " +
      "also that satellite-derived cover and human land use describe the same " +
      "ground in two different vocabularies rather than partitioning it " +
      "between them: a city park is present in both, and unioning the layers " +
      "double-counts it.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture base theme — background basemap layers; each row carries a " +
      "subtype plus a finer class. Coverage: water bodies such as canal, " +
      "lake, ocean, and river; natural land such as forest, grass, and sand; " +
      "human land use such as park, residential, and agriculture; " +
      "satellite-derived land cover such as forest, crop, and urban; man-made " +
      "infrastructure such as bridges, towers, piers, and power; and " +
      "bathymetric depth contours. Every row carries a coarse subtype enum " +
      "plus a finer class, but the vocabularies are per-layer and do not carry " +
      "across tables. Geometry type varies within the theme — satellite cover, " +
      "human land use, and depth contours are polygons; natural land, water, " +
      "and infrastructure mix points, lines, and polygons — so filter " +
      "ST_GeometryType(geometry) before ST_Area/ST_Length. Satellite cover and " +
      "human land use describe the same ground in two vocabularies rather than " +
      "partitioning it, so unioning them double-counts. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Water features near Amsterdam by class",
      "SELECT class, count(*) FROM overture.base.water " +
        `WHERE ${AMS_BBOX} GROUP BY class ORDER BY count(*) DESC`,
    ]),
  },
  buildings: {
    theme: "buildings",
    geometry: "Polygon",
    "vgi.doc_md":
      "## Buildings\n\nBuilding footprints (`building`) with height, class, " +
      "names, and roof/facade attributes, plus 3D `building_part` polygons " +
      "that reference a parent building.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture buildings theme: building (footprint Polygon) + building_part " +
      "(3D parts; building_part.building_id -> building.id). building.subtype " +
      "enum: agricultural, civic, commercial, education, entertainment, " +
      "industrial, medical, military, outbuilding, religious, residential, " +
      "service, transportation (class is finer). height/min_height in metres, " +
      "num_floors. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Tallest buildings in central Amsterdam",
      "SELECT id, names.primary AS name, height, num_floors " +
        `FROM overture.buildings.building WHERE ${AMS_BBOX} ` +
        "AND height IS NOT NULL ORDER BY height DESC LIMIT 20",
    ]),
  },
  divisions: {
    theme: "divisions",
    geometry: "Point, Polygon, or LineString (per type)",
    "vgi.doc_md":
      "## Divisions\n\nAdministrative divisions: `division` (label points), " +
      "`division_area` (filled polygons), and `division_boundary` (shared " +
      "border lines). Subtypes range from country down to neighborhood.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture divisions theme: division (label Point), division_area " +
      "(filled Polygon; division_area.division_id -> division.id), " +
      "division_boundary (border LineString; division_ids[left,right] -> " +
      "division.id). subtype enum (ordered): country, dependency, macroregion, " +
      "region, macrocounty, county, localadmin, locality, borough, macrohood, " +
      "neighborhood, microhood. admin_level is an integer (lower = higher " +
      "level). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Division areas covering Amsterdam, by subtype",
      "SELECT subtype, names.primary AS name, admin_level " +
        `FROM overture.divisions.division_area WHERE ${AMS_BBOX} ` +
        "ORDER BY admin_level",
    ]),
  },
  places: {
    theme: "places",
    geometry: "Point",
    "vgi.doc_md":
      "## Places\n\nPoints of interest — businesses, landmarks, services — " +
      "with names, categories, addresses, contact info, and a `confidence` " +
      "score. Categorise with `basic_category` / `taxonomy` (the legacy " +
      "`categories` struct was removed in the September 2026 release).\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture places theme: one table, place (Point). names.primary, " +
      "basic_category & taxonomy{primary,hierarchy[],alternates[]} (there is " +
      "no categories column — it was removed in the September 2026 release), " +
      "confidence in [0,1] (0 = does not exist), " +
      "operating_status in (open, temporarily_closed, permanently_closed). " +
      "Categories are an OPEN snake_case vocabulary (hundreds of values, e.g. " +
      "restaurant, cafe, hotel, bank, pharmacy) — discover with SELECT DISTINCT " +
      "basic_category, do NOT guess. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "High-confidence restaurants in central Amsterdam",
      "SELECT names.primary AS name, basic_category, confidence " +
        `FROM overture.places.place WHERE ${AMS_BBOX} ` +
        "AND basic_category = 'restaurant' AND confidence > 0.5 " +
        "ORDER BY confidence DESC LIMIT 25",
    ]),
  },
  transportation: {
    theme: "transportation",
    geometry: "LineString (segment) / Point (connector)",
    "vgi.doc_md":
      "## Transportation\n\nRoad, rail, and water network `segment` " +
      "center-lines and the `connector` points that join them. Segment " +
      "attributes (`class`, `road_flags`, `speed_limits`, ...) are often " +
      "rule-based structs.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Overture transportation theme: segment (center-line LineString) and " +
      "connector (Point; segment.connectors[].connector_id -> connector.id). " +
      "segment.subtype in (road, rail, water). road class enum: motorway, " +
      "trunk, primary, secondary, tertiary, residential, living_street, " +
      "unclassified, service, pedestrian, footway, steps, path, track, " +
      "cycleway, bridleway, unknown. rail class: funicular, light_rail, " +
      "monorail, narrow_gauge, standard_gauge, subway, tram, unknown. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Road segments in central Amsterdam by class",
      "SELECT class, count(*) FROM overture.transportation.segment " +
        `WHERE ${AMS_BBOX} AND subtype = 'road' ` +
        "GROUP BY class ORDER BY count(*) DESC",
    ]),
  },
  gers: {
    "vgi.doc_md":
      "## GERS — the Global Entity Reference System\n\n" +
      "Overture assigns every entity a stable GERS id (a `UUID`) and keeps it constant " +
      "across releases. This schema holds the machinery around those ids rather than " +
      "the entities themselves: it carries **no feature data** — no geometry, no " +
      "names — only identity, lifecycle, and provenance. Join an id here to the " +
      "matching theme table when you want the feature itself.\n\n" +
      "Reach for it to check whether an id you stored months ago is still valid, to " +
      "see what changed between two releases, and to trace an entity back to the " +
      "upstream records it was conflated from.\n\n" +
      "Note the retention asymmetry: Overture keeps only about two feature releases, " +
      "while this identity history goes back much further. For an entity whose " +
      "underlying feature data has already been retired, this is the only record " +
      "left, and the release-taking macros here are how you reach it.\n\n" +
      "**Access rules.** Nothing here can be scanned unbounded, but the bound differs " +
      "by object, so read each one's own documentation. Tables require either a " +
      "filter on `id` or all four bbox corners — one id lookup or one spatial " +
      "window. Where the underlying files cannot be pruned by either (random `UUID` " +
      "keys defeat parquet min/max statistics), the data is exposed as a macro that " +
      "takes its partition as arguments instead, so the read is bounded by " +
      "construction. Those partition-scoped lookups still read every file in the " +
      "partition, so expect minutes from outside `us-west-2`; an id lookup against " +
      "id-sorted files prunes to a single row group and answers in seconds.",
    "vgi.doc_llm":
      "GERS (Global Entity Reference System) identity tables — NO geometry, names, or " +
      "feature data; join their `id` to a theme table for that. registry: every GERS " +
      "id ever published {id, version, first_seen, last_seen, last_changed, path, " +
      "bbox}; NOT release-versioned; path is NULL for retired ids; covers only " +
      "building, place, segment, connector, division, division_area, " +
      "division_boundary. changelog: per-release diff {id, bbox, columns_changed[], " +
      "change_type, theme, type}; change_type in (added, removed, data_changed, " +
      "unchanged) and is a hive partition — always filter it, 'unchanged' dominates. " +
      "bridge_for(provider, theme, feature_type[, release]) is a MACRO not a table — " +
      "returns {id, dataset, record_id, update_time, resource, version, between[], " +
      "dataset_between[], provider, theme, type} for one partition across 16 " +
      "providers (osm, esri, meta, microsoft, foursquare, pinmeto, ...; releases " +
      "before 2026-08-19.0 take the old dataset names instead, e.g. OpenStreetMap); " +
      "the partition args are required " +
      "because a whole-release scan reads 2112 files; even one partition is 96 files " +
      "with no usable id statistics, so filter record_id rather than id when you can. " +
      "REQUIRED FILTERS: registry and " +
      "changelog need `id` OR all four bbox corners. Set s3_region='us-west-2' once " +
      "per session.",
    "vgi.example_queries": exampleQueries(
      [
        "Is a stored GERS id still live, and when did it last change?",
        "SELECT id, first_seen, last_seen, last_changed, path FROM overture.gers.registry " +
          "WHERE id = 'fea28f69-7afa-460c-b270-61ef74cd340c'",
      ],
      [
        "What was added near central Amsterdam in this release?",
        "SELECT theme, type, count(*) AS n FROM overture.gers.changelog " +
          `WHERE change_type = 'added' AND ${AMS_BBOX} GROUP BY theme, type ORDER BY n DESC`,
      ],
      [
        "Which source records back a given GERS id?",
        "SELECT record_id, update_time FROM " +
          "overture.gers.bridge_for('osm', 'buildings', 'building') " +
          "WHERE id = '86a01290-39aa-4bfb-9574-f64e758462c3'",
      ],
    ),
  },
  main: {
    "vgi.doc_md":
      "## main\n\n" +
      "Utility schema — the generic access layer over Overture. It holds the " +
      "`overture_read(theme, feature_type[, release])` table macro for " +
      "reaching any theme/type, or a non-default release, without going " +
      "through a themed table.\n\n" +
      "This is the **escape hatch**: unlike the themed tables it does **not** " +
      "enforce the four-corner bbox filter, so it can read the whole bucket. " +
      "Use it for aggregates, schema introspection, or a non-default release " +
      "— and mind the bytes you're about to read.",
    "vgi.doc_llm":
      "main schema: overture_read(theme, feature_type[, release]) macro. " +
      "Escape hatch with NO bbox enforcement — use for aggregates / schema " +
      "introspection / non-default releases; can read the whole bucket. " +
      "Note the param is feature_type (type is a reserved word).",
    "vgi.example_queries": exampleQueries(
      [
        "Schema of the places type without scanning data",
        "DESCRIBE SELECT * FROM overture.main.overture_read('places', 'place') LIMIT 0",
      ],
      [
        "Read a specific release via the 3-arg form (any currently-published " +
          "release; Overture retires releases after ~60 days)",
        "SELECT id, names FROM overture.main.overture_read('places', 'place', " +
          `'${OVERTURE_RELEASE}') WHERE ${AMS_BBOX} LIMIT 10`,
      ],
    ),
  },
};

// ---------------------------------------------------------------------------
// Per-type table tags. Each table's example queries carry the full four-corner
// bbox predicate so they run as-is; the spatial (ST_*) examples additionally
// need `LOAD spatial;` once per session (called out in each such description).
// ---------------------------------------------------------------------------

export const TABLE_TAGS: Record<string, Record<string, string>> = {
  address: {
    "vgi.doc_md":
      "Individual address points: house `number`, `street`, `unit`, " +
      "`postcode`, `postal_city`, `country`, and ordered `address_levels` " +
      "(largest-to-smallest admin areas).\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Address points (Point). Columns: number, street, unit, postcode, " +
      "postal_city, country (ISO-2), address_levels[]. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Addresses in central Amsterdam",
      "SELECT number, street, postcode FROM overture.addresses.address " +
        `WHERE ${AMS_BBOX} LIMIT 50`,
    ]),
  },
  place: {
    "vgi.doc_md":
      "Points of interest with `names`, categories (`basic_category` / " +
      "`taxonomy`), `addresses`, `websites` / " +
      "`phones` / `socials`, `brand`, `confidence`, and `operating_status`.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "POIs (Point). names.primary; basic_category is an OPEN snake_case " +
      "vocabulary (hundreds of values, e.g. restaurant, cafe, hotel, bank, " +
      "pharmacy) — discover with SELECT DISTINCT, do NOT guess (there is no " +
      "categories column — removed in the September 2026 release). " +
      "taxonomy{primary,hierarchy[],alternates[]}; " +
      "confidence in [0,1] (0 = does " +
      "not exist); operating_status in (open, temporarily_closed, " +
      "permanently_closed); contact via websites[]/phones[]/socials[]/emails[]. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Places by category in central Amsterdam",
        "SELECT basic_category, count(*) FROM overture.places.place " +
          `WHERE ${AMS_BBOX} GROUP BY basic_category ORDER BY count(*) DESC LIMIT 20`,
      ],
      [
        "Cafés with a website",
        "SELECT names.primary AS name, websites " +
          `FROM overture.places.place WHERE ${AMS_BBOX} ` +
          "AND basic_category = 'cafe' AND websites IS NOT NULL LIMIT 25",
      ],
    ),
  },
  building: {
    "vgi.doc_md":
      "Building footprints (Polygon) with `height`, `num_floors`, `class` / " +
      "`subtype`, `names`, and roof/facade attributes. `has_parts` flags " +
      "buildings detailed further by `building_part` rows.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Building footprints (Polygon). height/min_height in metres, num_floors. " +
      "subtype enum: agricultural, civic, commercial, education, " +
      "entertainment, industrial, medical, military, outbuilding, religious, " +
      "residential, service, transportation (class is finer). " +
      "has_parts = true -> detailed by building_part.building_id. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Tallest buildings in central Amsterdam",
        "SELECT id, names.primary AS name, height " +
          `FROM overture.buildings.building WHERE ${AMS_BBOX} ` +
          "AND height IS NOT NULL ORDER BY height DESC LIMIT 20",
      ],
      [
        "Export simplified footprints as GeoJSON (run LOAD spatial; first)",
        "SELECT id, ST_AsGeoJSON(ST_Simplify(geometry, 0.00005)) AS geojson " +
          `FROM overture.buildings.building WHERE ${AMS_BBOX} LIMIT 10`,
      ],
    ),
  },
  building_part: {
    "vgi.doc_md":
      "3D building parts (Polygon) that refine a parent building's form; " +
      "join `building_id` back to `buildings.building.id`. Carries the same " +
      "height/roof/facade attributes as `building`.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Building parts (Polygon, 3D detail). building_id -> building.id; " +
      "height, roof_* and facade_* attributes. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Building parts in central Amsterdam",
        "SELECT building_id, height, roof_shape " +
          `FROM overture.buildings.building_part WHERE ${AMS_BBOX} LIMIT 25`,
      ],
      [
        "Export simplified parts as WKT (run LOAD spatial; first)",
        "SELECT building_id, ST_AsText(ST_Simplify(geometry, 0.00005)) AS wkt " +
          `FROM overture.buildings.building_part WHERE ${AMS_BBOX} LIMIT 10`,
      ],
    ),
  },
  segment: {
    "vgi.doc_md":
      "Transportation network center-lines (LineString). `subtype` is " +
      "road/rail/water; `connectors` references the endpoint `connector` " +
      "features; many attributes (`speed_limits`, `access_restrictions`, " +
      "`road_flags`, `width_rules`) are rule-based structs.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Network center-lines (LineString). subtype in (road, rail, water). road " +
      "class enum: motorway, trunk, primary, secondary, tertiary, residential, " +
      "living_street, unclassified, service, pedestrian, footway, steps, path, " +
      "track, cycleway, bridleway, unknown. rail class: funicular, light_rail, " +
      "monorail, narrow_gauge, standard_gauge, subway, tram, unknown. " +
      "connectors[].connector_id -> connector.id. speed_limits / " +
      "access_restrictions / road_flags are rule-based structs. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Road segments by class in central Amsterdam",
        "SELECT class, count(*) FROM overture.transportation.segment " +
          `WHERE ${AMS_BBOX} AND subtype = 'road' GROUP BY class ` +
          "ORDER BY count(*) DESC",
      ],
      [
        "Total road length in metres by class (run LOAD spatial; SET geometry_always_xy = true; first)",
        "SELECT class, round(sum(ST_Length_Spheroid(geometry))) AS metres " +
          `FROM overture.transportation.segment WHERE ${AMS_BBOX} ` +
          "AND subtype = 'road' GROUP BY class ORDER BY metres DESC",
      ],
    ),
  },
  connector: {
    "vgi.doc_md":
      "Connection points (Point) that join transportation `segment` " +
      "features at their endpoints/intersections.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Connector points (Point) joining segments — referenced from " +
      "segment.connectors[].connector_id. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Connectors in central Amsterdam",
      `SELECT id FROM overture.transportation.connector WHERE ${AMS_BBOX} LIMIT 50`,
    ]),
  },
  division: {
    "vgi.doc_md":
      "Administrative division label points. `subtype` runs country down to " +
      "neighborhood; `hierarchies` chains each feature up to its country; " +
      "`population`, `capital_*`, and `perspectives` (disputed-boundary " +
      "views) round it out.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Division label points (Point). subtype enum (ordered): country, " +
      "dependency, macroregion, region, macrocounty, county, localadmin, " +
      "locality, borough, macrohood, neighborhood, microhood. admin_level " +
      "(int), parent_division_id -> division.id, hierarchies[], population. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Divisions covering Amsterdam, by subtype",
      "SELECT subtype, names.primary AS name, population " +
        `FROM overture.divisions.division WHERE ${AMS_BBOX} ORDER BY subtype`,
    ]),
  },
  division_area: {
    "vgi.doc_md":
      "Administrative division polygons (the filled area of a `division`); " +
      "join `division_id` back to `divisions.division.id`. `is_land` / " +
      "`is_territorial` distinguish land-clipped vs maritime extents.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Division polygons (Polygon). division_id -> division.id; subtype " +
      "(country..neighborhood), admin_level, is_land (land-clipped) / " +
      "is_territorial (maritime). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Land area polygons covering Amsterdam",
        "SELECT subtype, names.primary AS name, admin_level " +
          `FROM overture.divisions.division_area WHERE ${AMS_BBOX} ` +
          "AND is_land ORDER BY admin_level",
      ],
      [
        "Simplified neighborhood polygons as GeoJSON (run LOAD spatial; first)",
        "SELECT names.primary AS name, " +
          "ST_AsGeoJSON(ST_Simplify(geometry, 0.0005)) AS geojson " +
          `FROM overture.divisions.division_area WHERE ${AMS_BBOX} ` +
          "AND subtype = 'neighborhood'",
      ],
    ),
  },
  division_boundary: {
    "vgi.doc_md":
      "Border lines shared between two divisions of the same subtype. " +
      "`division_ids` are the [left, right] divisions along the line; " +
      "`is_disputed` / `perspectives` capture contested borders.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Division boundary lines (LineString). division_ids[left,right] -> " +
      "division.id; subtype, admin_level, is_disputed, perspectives. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Administrative boundaries across Noord-Holland by subtype",
      "SELECT subtype, class, admin_level " +
        `FROM overture.divisions.division_boundary WHERE ${NOORD_HOLLAND_BBOX} ` +
        "LIMIT 50",
    ]),
  },
  water: {
    "vgi.doc_md":
      "Oceans, lakes, rivers, and other water features. `subtype` / `class` " +
      "classify them; `is_intermittent` / `is_salt` are booleans.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Water features (Point/LineString/Polygon). subtype enum: canal, " +
      "human_made, lake, ocean, physical, pond, reservoir, river, spring, " +
      "stream, wastewater, water (class is finer). is_intermittent, is_salt. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Water features near Amsterdam by class",
        "SELECT class, count(*) FROM overture.base.water " +
          `WHERE ${AMS_BBOX} GROUP BY class ORDER BY count(*) DESC`,
      ],
      [
        "Largest water polygons by area in m2 (run LOAD spatial; SET geometry_always_xy = true; first)",
        "SELECT class, names.primary AS name, " +
          "ST_Area_Spheroid(geometry) AS area_m2 " +
          `FROM overture.base.water WHERE ${AMS_BBOX} ` +
          "AND ST_GeometryType(geometry) IN ('POLYGON','MULTIPOLYGON') " +
          "ORDER BY area_m2 DESC LIMIT 10",
      ],
    ),
  },
  land: {
    "vgi.doc_md":
      "Natural physical land features (peaks, forests, sand, ...). " +
      "`subtype` / `class` classify them; `elevation` where applicable.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Natural land features (Point/LineString/Polygon). subtype enum: crater, " +
      "desert, forest, glacier, grass, land, physical, reef, rock, sand, " +
      "shrub, tree, wetland (class is finer, e.g. peak/forest/beach). " +
      "elevation (m). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Land features near Amsterdam by class",
      "SELECT class, count(*) FROM overture.base.land " +
        `WHERE ${AMS_BBOX} GROUP BY class ORDER BY count(*) DESC`,
    ]),
  },
  land_use: {
    "vgi.doc_md":
      "Human land-use polygons (parks, residential, agriculture, ...). " +
      "`subtype` / `class` classify the use.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Land-use polygons. subtype enum includes: agriculture, cemetery, " +
      "construction, developed, education, entertainment, golf, grass, " +
      "landfill, medical, military, park, pedestrian, protected, recreation, " +
      "religious, residential, resource_extraction (class is finer). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries(
      [
        "Land-use polygons near Amsterdam by subtype",
        "SELECT subtype, count(*) FROM overture.base.land_use " +
          `WHERE ${AMS_BBOX} GROUP BY subtype ORDER BY count(*) DESC`,
      ],
      [
        "Total area per land-use subtype in m2 (run LOAD spatial; SET geometry_always_xy = true; first)",
        "SELECT subtype, round(sum(ST_Area_Spheroid(geometry))) AS area_m2 " +
          `FROM overture.base.land_use WHERE ${AMS_BBOX} ` +
          "GROUP BY subtype ORDER BY area_m2 DESC",
      ],
    ),
  },
  land_cover: {
    "vgi.doc_md":
      "Satellite-derived land-cover polygons (forest, urban, crop, ...). " +
      "`cartography` carries zoom hints.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Satellite land-cover polygons. subtype enum: barren, crop, forest, " +
      "grass, mangrove, moss, shrub, snow, urban, wetland. " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Land-cover polygons over rural Waterland (north of Amsterdam) by subtype",
      "SELECT subtype, count(*) FROM overture.base.land_cover " +
        `WHERE ${RURAL_NL_BBOX} GROUP BY subtype ORDER BY count(*) DESC`,
    ]),
  },
  infrastructure: {
    "vgi.doc_md":
      "Infrastructure features — bridges, towers, piers, power lines, etc. " +
      "`subtype` / `class` classify them; geometry may be point, line, or " +
      "polygon.\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Infrastructure (Point/LineString/Polygon). subtype enum: aerialway, " +
      "airport, barrier, bridge, communication, emergency, manhole, " +
      "pedestrian, pier, power, quay, recreation, tower, transit, " +
      "transportation, utility, waste_management, water (class is finer). " +
      "level, height (m). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Infrastructure near Amsterdam by class",
      "SELECT class, count(*) FROM overture.base.infrastructure " +
        `WHERE ${AMS_BBOX} GROUP BY class ORDER BY count(*) DESC`,
    ]),
  },
  registry: {
    "vgi.doc_md":
      "Every GERS id Overture has ever published, with its lifecycle: " +
      "`first_seen`, `last_seen`, `last_changed`, and the `path` where the feature " +
      "lives. **Not release-versioned** — one global table, updated in place.\n\n" +
      'This is the table that answers "is the id I stored six months ago still ' +
      'valid, and has it moved?". A `path` of NULL means the id is retired: it is ' +
      "no longer in any current release, but the registry still remembers it.\n\n" +
      "Covers building, place, segment, connector, division, division_area, and " +
      "division_boundary only — not addresses, base layers, or building_part.\n\n" +
      "Requires a filter on `id` **or** all four bbox corners.",
    "vgi.doc_llm":
      "Every GERS id ever published {id, version, first_seen, last_seen, " +
      "last_changed, path, bbox}. NOT release-versioned — one global table. path is " +
      "NULL for retired ids (no longer in any release). Covers only building, place, " +
      "segment, connector, division, division_area, division_boundary. Use to " +
      "validate a stored id, find when an entity changed, or discover newly added " +
      "entities via first_seen. REQUIRES a filter on id OR all four bbox corners.",
    "vgi.example_queries": exampleQueries(
      [
        "Look one GERS id up — validity, lifecycle, and where it lives",
        "SELECT id, version, first_seen, last_seen, last_changed, path " +
          "FROM overture.gers.registry WHERE id = 'fea28f69-7afa-460c-b270-61ef74cd340c'",
      ],
      [
        "Which feature types the registry covers, within a small bbox",
        `SELECT path, count(*) AS n FROM overture.gers.registry WHERE ${AMS_BBOX} ` +
          "GROUP BY path ORDER BY n DESC",
      ],
    ),
  },
  changelog: {
    "vgi.doc_md":
      "What changed between the previous release and this one, per entity: " +
      "`change_type` is added / removed / data_changed / unchanged, and " +
      "`columns_changed` names the differing columns.\n\n" +
      "`change_type`, `theme`, and `type` are Hive-partition columns, so filtering " +
      "on them prunes whole directories before any data is read. Do filter " +
      "`change_type` — `unchanged` dwarfs the other three partitions.\n\n" +
      "Requires a filter on `id` **or** all four bbox corners.",
    "vgi.doc_llm":
      "Per-release entity diff {id, bbox, columns_changed[], change_type, theme, " +
      "type}. change_type in (added, removed, data_changed, unchanged). change_type/" +
      "theme/type are hive partitions — filter them to prune directories; the " +
      "'unchanged' partition dominates so always constrain change_type. Join id back " +
      "to a theme table for names/geometry. REQUIRES a filter on id OR all four bbox " +
      "corners.",
    "vgi.example_queries": exampleQueries(
      [
        "What was added in central Amsterdam this release, by theme",
        "SELECT theme, type, count(*) AS n FROM overture.gers.changelog " +
          `WHERE change_type = 'added' AND ${AMS_BBOX} GROUP BY theme, type ORDER BY n DESC`,
      ],
      [
        "Which columns changed on modified places in central Amsterdam",
        "SELECT column_changed, count(*) AS n FROM (" +
          "SELECT unnest(columns_changed) AS column_changed FROM overture.gers.changelog " +
          `WHERE change_type = 'data_changed' AND theme = 'places' AND ${AMS_BBOX}) ` +
          "GROUP BY column_changed ORDER BY n DESC",
      ],
    ),
  },
  bathymetry: {
    "vgi.doc_md":
      "Underwater depth-contour polygons. `depth` is metres below surface " +
      "(positive downward).\n\n" +
      SESSION_MD,
    "vgi.doc_llm":
      "Bathymetry depth-contour polygons. depth in metres (positive downward). " +
      LLM_FOOTER,
    "vgi.example_queries": exampleQueries([
      "Ocean depth contours in a mid-Atlantic box (bathymetry is deep-ocean only)",
      "SELECT depth, count(*) FROM overture.base.bathymetry " +
        `WHERE ${ATLANTIC_BBOX} GROUP BY depth ORDER BY depth`,
    ]),
  },
};

// ---------------------------------------------------------------------------
// Discoverability tags (vgi-lint VGI123 classifier, VGI124 title, VGI126
// keywords). Injected onto every schema and table at construction time so the
// data maps above stay focused on docs/examples. Titles are human display
// names; keywords are JSON arrays of search terms / synonyms.
// ---------------------------------------------------------------------------

const SCHEMA_TITLES: Record<string, string> = {
  addresses: "Address Points",
  base: "Base Map Layers",
  buildings: "Building Footprints & Parts",
  divisions: "Administrative Divisions",
  places: "Points of Interest",
  transportation: "Transportation Network",
  gers: "GERS Identity & Provenance",
  main: "Generic Readers",
};

const SCHEMA_KEYWORDS: Record<string, string[]> = {
  addresses: [
    "addresses",
    "address points",
    "house number",
    "street",
    "postcode",
  ],
  base: [
    "base",
    "land",
    "water",
    "land use",
    "land cover",
    "infrastructure",
    "bathymetry",
  ],
  buildings: [
    "buildings",
    "building footprints",
    "3d buildings",
    "height",
    "floors",
  ],
  divisions: [
    "divisions",
    "administrative boundaries",
    "countries",
    "regions",
    "boundaries",
  ],
  places: ["places", "points of interest", "poi", "businesses", "landmarks"],
  transportation: [
    "transportation",
    "roads",
    "rail",
    "segments",
    "connectors",
    "network",
  ],
  gers: [
    "gers",
    "entity id",
    "registry",
    "changelog",
    "bridge files",
    "provenance",
    "conflation",
  ],
  main: ["overture_read", "full scan", "escape hatch", "schema introspection"],
};

const TABLE_TITLES: Record<string, string> = {
  address: "Address Points",
  bathymetry: "Bathymetry Depth Contours",
  infrastructure: "Infrastructure Features",
  land: "Natural Land Features",
  land_cover: "Satellite Land Cover",
  land_use: "Human Land Use",
  water: "Water Features",
  building: "Building Footprints",
  building_part: "Building Parts",
  division: "Division Label Points",
  division_area: "Division Areas",
  division_boundary: "Division Boundaries",
  place: "Places",
  segment: "Transportation Segments",
  connector: "Transportation Connectors",
  registry: "GERS Registry",
  changelog: "GERS Changelog",
};

const TABLE_KEYWORDS: Record<string, string[]> = {
  address: ["address", "house number", "street", "postcode", "postal"],
  bathymetry: ["bathymetry", "depth", "underwater", "depth contour"],
  infrastructure: ["infrastructure", "bridge", "tower", "pier", "power line"],
  land: ["land", "natural", "peak", "forest", "sand"],
  land_cover: ["land cover", "satellite", "forest", "crop", "urban"],
  land_use: ["land use", "park", "residential", "agriculture", "recreation"],
  water: ["water", "ocean", "lake", "river", "stream"],
  building: ["building", "footprint", "height", "floors", "roof"],
  building_part: ["building part", "3d", "roof", "facade", "building_id"],
  division: ["division", "country", "region", "locality", "neighborhood"],
  division_area: [
    "division area",
    "country polygon",
    "region polygon",
    "admin area",
  ],
  division_boundary: [
    "division boundary",
    "border",
    "boundary line",
    "disputed",
  ],
  place: ["place", "poi", "business", "restaurant", "category"],
  segment: ["segment", "road", "rail", "center-line", "speed limit"],
  connector: ["connector", "intersection", "junction", "endpoint"],
  registry: [
    "gers registry",
    "entity id",
    "lifecycle",
    "first seen",
    "retired id",
  ],
  changelog: ["gers changelog", "diff", "added", "removed", "data changed"],
};

/** Build a `vgi.categories` registry JSON string from [name, title, description]. */
function categories(...cats: Array<[string, string, string]>): string {
  return JSON.stringify(
    cats.map(([name, title, description]) => ({ name, title, description })),
  );
}

// Per-schema `vgi.categories` navigation registry (vgi-lint VGI413). Each
// schema with objects declares an ordered set of navigation sections; every
// table/macro then references one by name via `vgi.category` (VGI411/VGI409).
// Every declared category must have at least one member object (VGI412), so the
// `base` split below keeps each of its three sections populated.
const SCHEMA_CATEGORIES: Record<string, string> = {
  addresses: categories([
    "addresses",
    "Address Points",
    "Individual address points with house number, street, and postcode.",
  ]),
  base: categories(
    [
      "land",
      "Land",
      "Natural land, satellite land cover, and human land use surfaces.",
    ],
    [
      "water",
      "Water & Bathymetry",
      "Water bodies and bathymetric depth contours.",
    ],
    [
      "infrastructure",
      "Infrastructure",
      "Human-built infrastructure such as bridges, towers, piers, and power.",
    ],
  ),
  buildings: categories([
    "buildings",
    "Buildings",
    "Building footprints and their 3D parts.",
  ]),
  divisions: categories([
    "divisions",
    "Administrative Divisions",
    "Division label points, filled areas, and boundary lines.",
  ]),
  places: categories([
    "places",
    "Places",
    "Points of interest — businesses, landmarks, and services.",
  ]),
  transportation: categories([
    "transportation",
    "Transportation Network",
    "Road, rail, and water segments and the connectors that join them.",
  ]),
  gers: categories(
    [
      "identity",
      "Identity & Lifecycle",
      "Stable GERS ids and how they change across releases.",
    ],
    [
      "provenance",
      "Provenance",
      "Crosswalks from a GERS id back to the source records it was built from.",
    ],
  ),
  main: categories([
    "access",
    "Generic Readers",
    "Generic table macros for reaching any theme/type or a non-default release.",
  ]),
};

/** Each table's primary `vgi.category` — a name defined in its schema's registry. */
const TABLE_CATEGORY: Record<string, string> = {
  address: "addresses",
  bathymetry: "water",
  water: "water",
  land: "land",
  land_cover: "land",
  land_use: "land",
  infrastructure: "infrastructure",
  building: "buildings",
  building_part: "buildings",
  division: "divisions",
  division_area: "divisions",
  division_boundary: "divisions",
  place: "places",
  segment: "transportation",
  connector: "transportation",
  registry: "identity",
  changelog: "identity",
};

function required<T>(map: Record<string, T>, key: string, what: string): T {
  const value = map[key];
  if (value === undefined) {
    throw new Error(
      `Missing ${what} for '${key}'. Add it to src/metadata.ts — every theme/type must ` +
        "carry discovery metadata or vgi-lint fails.",
    );
  }
  return value;
}

/** Discoverability tags (classifier + title + keywords + category registry) for a theme schema. */
export function schemaDiscoveryTags(theme: string): Record<string, string> {
  return {
    domain: DOMAIN,
    category: theme,
    "vgi.title": required(SCHEMA_TITLES, theme, "schema title"),
    "vgi.keywords": keywords(
      ...required(SCHEMA_KEYWORDS, theme, "schema keywords"),
    ),
    "vgi.categories": required(SCHEMA_CATEGORIES, theme, "schema categories"),
  };
}

/** Discoverability tags (classifier + title + keywords + primary category) for a table. */
export function tableDiscoveryTags(
  theme: string,
  featureType: string,
): Record<string, string> {
  return {
    domain: DOMAIN,
    category: theme,
    "vgi.category": required(TABLE_CATEGORY, featureType, "table category"),
    "vgi.title": required(TABLE_TITLES, featureType, "table title"),
    "vgi.keywords": keywords(
      ...required(TABLE_KEYWORDS, featureType, "table keywords"),
    ),
  };
}

/**
 * Tags for the GERS release macros (`changelog_at` / `bridge_at`).
 *
 * `what` is the human name of the dataset ("changelog" / "bridge files").
 */
export function gersMacroTags(
  name: string,
  what: string,
): Record<string, string> {
  const isChangelog = name === "changelog_at";
  const prefix = `s3://overturemaps-us-west-2/${isChangelog ? "changelog" : "bridgefiles"}`;
  return {
    domain: DOMAIN,
    category: "gers",
    "vgi.category": isChangelog ? "identity" : "provenance",
    "vgi.title": isChangelog
      ? "Changelog for Any Release"
      : "Bridge Files for Any Release",
    "vgi.keywords": keywords(
      "gers",
      what,
      "release",
      "history",
      "escape hatch",
      "read_parquet",
    ),
    "vgi.doc_llm":
      `${name}(release) table macro. Reads the GERS ${what} for any published ` +
      `release from ${prefix}/<release>/, not just the catalog's pinned one — ` +
      "these datasets retain far more history than the feature releases do. " +
      "Escape hatch with NO required filters; can read the whole dataset, so " +
      "constrain it yourself.",
    "vgi.doc_md":
      `## ${name}(release)\n\n` +
      `Reads the GERS ${what} for **any** published release, not just the one the ` +
      "catalog is pinned to.\n\n" +
      "This exists because the retention windows differ: Overture keeps only about " +
      "two feature releases, while the changelog and bridge files go back much " +
      "further. For history whose underlying feature data has already been retired, " +
      "this macro is the only way in.\n\n" +
      "Like the other macros it is an **escape hatch** — no required filters, so it " +
      "can read the whole dataset. Constrain it yourself.",
    "vgi.example_queries": exampleQueries(
      isChangelog
        ? [
            "Count changes by type in an older release than the catalog is pinned to",
            "SELECT change_type, count(*) AS n FROM overture.gers.changelog_at('2026-06-17.0') " +
              "WHERE theme = 'divisions' GROUP BY change_type ORDER BY n DESC",
          ]
        : [
            "Sample the GERS id to OpenStreetMap record crosswalk for buildings",
            "SELECT id, record_id, update_time FROM " +
              "overture.gers.bridge_for('osm', 'buildings', 'building') LIMIT 5",
          ],
    ),
  };
}

/** Tags for the `overture_read` macro. `release` is the catalog's resolved release. */
export function macroTags(release: string): Record<string, string> {
  return {
    domain: DOMAIN,
    category: "main",
    "vgi.category": "access",
    "vgi.title": "Read Any Overture Theme/Type",
    "vgi.keywords": keywords(
      "overture_read",
      "full scan",
      "escape hatch",
      "release",
      "read_parquet",
    ),
    "vgi.doc_llm":
      "overture_read(theme, feature_type[, release]) table macro. Reads " +
      "any Overture theme/type as a table, optionally pinned to a release " +
      "(defaults to the catalog release). Escape hatch with NO bbox " +
      "enforcement — use for aggregates / schema introspection / " +
      "non-default releases; can read the whole bucket. The parameter is " +
      "named feature_type because type is a reserved word.",
    "vgi.doc_md":
      "## overture_read(theme, feature_type[, release])\n\n" +
      "Generic table macro that reads any Overture theme/type as a table " +
      "— or a non-default release — and binds lazily, so it costs nothing " +
      "at attach time.\n\n" +
      "It reaches the same data as the themed tables but by theme/type " +
      "partition name directly; the parameter is named `feature_type` " +
      "because `type` is a DuckDB reserved word.\n\n" +
      "The **escape hatch**: unlike the themed tables it does **not** " +
      "enforce the four-corner bbox filter, so it can read the whole " +
      "bucket — document the bytes you're about to read.",
    "vgi.example_queries": exampleQueries(
      [
        "Schema of the places type without scanning data",
        "DESCRIBE SELECT * FROM overture.main.overture_read('places', 'place') LIMIT 0",
      ],
      [
        "Read a specific release via the 3-arg form (any currently-published " +
          "release; Overture retires releases after ~60 days)",
        "SELECT id, names FROM overture.main.overture_read('places', 'place', " +
          `'${release}') WHERE ${AMS_BBOX} LIMIT 10`,
      ],
    ),
  };
}
