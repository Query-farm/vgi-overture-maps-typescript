// Per-column documentation, surfaced through DuckDB's catalog (visible via
// duckdb_columns(), DESCRIBE, the .schema dot-command, and most BI tools).
//
// Comments are assembled from three layers — common columns, a per-table
// geometry comment, and per-type extras — then trimmed by
// `columnCommentsForSchema` to the columns the parquet schema actually carries
// (TableDescriptor.columnComments silently ignores unknown keys, but trimming
// keeps the served metadata honest and mirrors the Python worker).

/** Columns common across (nearly) all Overture types. `geometry` is added per
 *  table with the type-specific shape interpolated in. */
const COMMON_COLUMN_COMMENTS: Record<string, string> = {
  id: "Stable GERS (Global Entity Reference System) identifier for this feature.",
  bbox:
    "Axis-aligned bounding box struct {xmin, ymin, xmax, ymax}, each a DOUBLE " +
    "in degrees (WGS84 lon/lat). Push spatial range predicates onto these " +
    "subfields for native GeoParquet row-group pruning.",
  version:
    "Feature version: an integer count incremented each release the feature changes.",
  theme: "Overture theme constant (e.g. 'places', 'buildings').",
  type: "Overture type constant (e.g. 'place', 'building').",
  sources:
    "Provenance: an array of structs [{property, dataset, license, record_id, " +
    "update_time, confidence, between, provider, resource, version}] describing " +
    "the upstream sources for this " +
    "feature. `confidence` is a ratio in [0, 1]; `property` names the field the " +
    "entry applies to (empty = the whole feature); `between` is a [start, end] " +
    "position ratio for a linearly-referenced span. `provider` / `resource` / " +
    "`version` identify the upstream source and supersede the deprecated " +
    "`dataset` (still populated for compatibility). Join " +
    "`record_id` to gers.bridge_for to reach the source feature.",
  names:
    "Names struct {primary, common, rules[]} — canonical name plus translations " +
    "and variant rules (a nested struct, not a scalar).",
};

function geometryComment(shape: string): string {
  return (
    `${shape} geometry, typed as GEOMETRY('OGC:CRS84') via geoarrow.wkb ` +
    "extension metadata (GEOMETRY is a core DuckDB type since 1.5; falls back " +
    "to raw WKB BLOB on a client without it — use ST_GeomFromWKB to decode)."
  );
}

// Descriptions shared by several Overture types (mostly the base-theme OSM
// pass-through fields and divisions). Defined once to avoid drift, then
// referenced from the per-type maps below. A column only receives the comment
// if it actually exists in that type's parquet, so reusing these freely is safe.
const LEVEL_COMMENT =
  "Z-order of the feature relative to others; 0 is ground/visual level " +
  "(distinct from elevation — negative values may still be above ground).";
const WIKIDATA_COMMENT =
  "Wikidata QID for this feature, if available (e.g. 'Q90'; https://www.wikidata.org/).";
const SOURCE_TAGS_COMMENT =
  "Selected raw attributes/tags passed through from the original source " +
  "data (mostly OSM key/value pairs).";
const SURFACE_COMMENT =
  "Surface material, normalized from the source OSM tag " +
  "(asphalt, gravel, grass, sand, ...).";
const ELEVATION_COMMENT = "Elevation above sea level in metres.";
const CARTOGRAPHY_COMMENT =
  "Cartographic display hints struct (integer min_zoom, max_zoom, and sort_key) " +
  "for optimal map rendering.";

/** Per-type extra columns. Keys are output column names. */
const TYPE_COLUMN_COMMENTS: Record<string, Record<string, string>> = {
  // -- Places ---------------------------------------------------------------
  place: {
    basic_category:
      "Simplified mid-level category in snake_case (e.g. 'pizza_restaurant'), " +
      "derived from taxonomy.primary; empty when the place has no category.",
    taxonomy:
      "Place category within the Overture taxonomy: {primary, hierarchy[], alternates[]}.",
    brand: "Brand struct {names, wikidata_id} (a nested struct, not a scalar).",
    addresses: "Postal addresses [{freeform, locality, postcode, region, country}].",
    websites: "URLs for the place's web presence.",
    socials: "Social-media URLs.",
    emails: "Contact email addresses.",
    phones: "Contact phone numbers.",
    confidence:
      "Confidence the place exists, in [0, 1]; 0 means known not to exist " +
      "(permanently-closed places score 0). Absent when unknown.",
    operating_status:
      "Operating status: 'open', 'temporarily_closed', or " +
      "'permanently_closed' (not an opening-hours / open-now indicator).",
  },
  // -- Buildings ------------------------------------------------------------
  building: {
    subtype: "Broad use category (commercial, residential, industrial, ...).",
    class: "Specific purpose classification within the subtype.",
    height: "Building height in metres (lowest to highest point).",
    num_floors: "Number of above-ground floors.",
    num_floors_underground: "Number of below-ground floors.",
    min_height: "Base elevation in metres (for floating/elevated structures).",
    min_floor: "Starting floor: an integer floor number (for floating/elevated structures).",
    level: "Z-order relative to ground (0 = ground level).",
    is_underground: "True if the entire structure sits below ground.",
    has_parts: "True if associated building_part features describe this building's 3D form.",
    facade_color: "Hex colour of the facade (#rgb or #rrggbb).",
    facade_material: "Facade surface material.",
    roof_color: "Hex colour of the roof.",
    roof_material: "Roof surface material.",
    roof_shape: "Roof shape (flat, hipped, gabled, ...).",
    roof_direction: "Roof ridge bearing in degrees, 0..360.",
    roof_orientation: "Roof orientation relative to the building footprint.",
    roof_height: "Roof height in metres.",
  },
  building_part: {
    building_id: "GERS id of the parent building this part belongs to.",
    height: "Part height in metres.",
    num_floors: "Number of above-ground floors covered by this part.",
    num_floors_underground: "Number of below-ground floors of this part.",
    min_height: "Base elevation in metres.",
    min_floor: "Starting floor (an integer floor number).",
    is_underground: "True if the entire part sits completely below ground.",
    level: LEVEL_COMMENT,
    roof_shape: "Roof shape of this building part.",
    roof_material: "Roof surface material.",
    roof_color: "Hex roof colour.",
    roof_direction: "Roof ridge bearing in degrees, 0..360.",
    roof_orientation: "Roof orientation relative to the footprint ('along' or 'across').",
    roof_height: "Roof height in metres (base of roof to highest point).",
    facade_material: "Facade surface material.",
    facade_color: "Hex facade colour.",
  },
  // -- Transportation -------------------------------------------------------
  segment: {
    subtype: "Network class: road, rail, or water.",
    class: "Sub-classification (RoadClass / RailClass) within the subtype.",
    subclass:
      "Refines the expected usage of the segment without overlapping class " +
      "(e.g. 'link', 'sidewalk', 'crosswalk', 'parking_aisle').",
    connectors:
      "References to the connector features that endpoint this segment: an " +
      "array of structs [{id, linear_reference}] (linear_reference is a " +
      "position ratio in [0, 1] along the segment).",
    access_restrictions:
      "Rules (an array of structs) governing who/what may enter the segment.",
    prohibited_transitions:
      "Forbidden routing transitions out of this segment (an array of rule structs).",
    level_rules: "Z-order stacking rules along the segment (overpasses, tunnels).",
    road_surface: "Road surface material(s); single value or rule-based.",
    road_flags: "Boolean road attributes (bridge, tunnel, construction, ...).",
    width_rules: "Edge-to-edge width in metres; constant or rule-based.",
    speed_limits:
      "Speed-limit values (in km/h) keyed by direction/vehicle class, as an " +
      "array of rule structs.",
    destinations: "Signposted destinations observable along this segment.",
    routes: "Named/numbered routes this segment belongs to (an array of route structs).",
    subclass_rules:
      "Categorical sub-classifications layered on top of class (an array of rule structs).",
    rail_flags: "Boolean rail attributes (an array of flag structs).",
  },
  connector: {},
  // -- Addresses ------------------------------------------------------------
  address: {
    country: "ISO 3166-1 alpha-2 country code.",
    address_levels: "Sub-country administrative areas, largest-to-smallest (1..5 items).",
    number: "Building/house number.",
    street: "Street name (may embed type / directional / suffix).",
    unit: "Secondary unit (apartment, floor, suite, ...).",
    postal_city: "City name used by the postal authority.",
    postcode: "Postal code.",
  },
  // -- Divisions ------------------------------------------------------------
  division: {
    subtype:
      "Division kind from an ordered, hierarchical list: country, region, " +
      "county, locality, neighborhood, microhood, macrohood, ...",
    class:
      "Settlement class for locality-type divisions: " +
      "megacity, city, town, village, or hamlet.",
    country: "ISO 3166-1 alpha-2 country code this division represents or belongs to.",
    region: "ISO 3166-2 principal subdivision code this division represents or belongs to.",
    local_type:
      "Localized local name for the subtype (e.g. a 'region' that is locally " +
      "a 'province' or 'canton'); an Overture common-names struct.",
    admin_level:
      "Numeric position in the country's admin hierarchy (lower = higher-level " +
      "unit); present for country/region/county/... subtypes.",
    parent_division_id: "GERS id of the parent division (required for non-country subtypes).",
    hierarchies:
      "Hierarchies this division participates in; the first is the default. " +
      "Each is a chain [{division_id, subtype, name}] up to the country.",
    norms: "Local norms useful for mapping, e.g. {driving_side: 'left' | 'right'}.",
    population: "Population count (non-negative integer).",
    capital_division_ids:
      "GERS ids of this division's capital divisions (capital cities, county seats, ...).",
    capital_of_divisions:
      "Divisions [{division_id, subtype}] that this division is the capital of.",
    perspectives:
      "{accepted_by, disputed_by} country lists for a politically-disputed " +
      "division; absent when the division is undisputed.",
    cartography:
      "Cartographic display hints struct (prominence, integer min_zoom, " +
      "max_zoom, sort_key); prominence reflects Overture's view of the " +
      "division's significance.",
    wikidata: WIKIDATA_COMMENT,
  },
  division_area: {
    subtype: "Administrative classification (country, region, county, ...).",
    class: "Land or maritime designation.",
    country: "ISO 3166-1 alpha-2 country code.",
    region: "ISO 3166-2 principal subdivision code.",
    division_id: "GERS id of the parent Division feature this area belongs to.",
    admin_level: "Numeric admin level (integer; lower = higher-level unit).",
    is_land:
      "True if the polygon is clipped to land (excludes territorial waters). As of " +
      "schema v1.18.0 this is no longer mutually exclusive with is_territorial — " +
      "both may be true, so don't treat them as a partition.",
    is_territorial:
      "True if the polygon approximates territorial waters. As of schema v1.18.0 " +
      "this is no longer mutually exclusive with is_land — both may be true.",
  },
  division_boundary: {
    subtype: "Subtype of the two divisions this boundary separates (region, county, ...).",
    class: "Land or maritime designation.",
    division_ids:
      "GERS ids of the two divisions on the [left, right] of the boundary " +
      "line, viewed facing along the geometry's orientation.",
    admin_level:
      "Numeric admin level (lower = higher-level unit); present for " +
      "country/region/county/... boundaries.",
    is_land:
      "True if the geometry is the land-clipped (non-maritime) boundary, " +
      "intended for map rendering.",
    is_territorial:
      "True if the geometry approximates the maritime/territorial boundary " +
      "(includes water area), intended for reverse-geocoding etc.",
    is_disputed:
      "True if entities dispute this boundary, or it is a best-guess; " +
      "see perspectives for who disputes it.",
    perspectives:
      "{accepted_by, disputed_by} country lists for a disputed boundary; " +
      "absent when the boundary is undisputed.",
    country:
      "ISO 3166-1 alpha-2 country code shared by both sides " +
      "(present only on sub-country boundaries).",
    region:
      "ISO 3166-2 subdivision code shared by both sides " +
      "(present only on intra-subdivision boundaries).",
  },
  // -- Base layers ----------------------------------------------------------
  land: {
    subtype: "Land subtype (e.g. 'physical' for natural features).",
    class: "Specific class (e.g. 'peak', 'volcano', 'forest', 'sand').",
    elevation: ELEVATION_COMMENT,
    level: LEVEL_COMMENT,
    surface: SURFACE_COMMENT,
    wikidata: WIKIDATA_COMMENT,
    source_tags: SOURCE_TAGS_COMMENT,
  },
  water: {
    subtype: "Water subtype (e.g. 'ocean', 'lake', 'river', 'stream').",
    class: "Specific class within the subtype.",
    is_intermittent: "True if the water feature is seasonal / intermittent.",
    is_salt: "True if the water is saline.",
    level: LEVEL_COMMENT,
    wikidata: WIKIDATA_COMMENT,
    source_tags: SOURCE_TAGS_COMMENT,
  },
  land_cover: {
    subtype: "Cover type derived from satellite imagery (forest, urban, crop, ...).",
    cartography: CARTOGRAPHY_COMMENT,
  },
  land_use: {
    subtype: "Land-use class (residential, commercial, recreation, agriculture, ...).",
    class: "Specific class within the subtype.",
    surface: SURFACE_COMMENT,
    elevation: ELEVATION_COMMENT,
    level: LEVEL_COMMENT,
    wikidata: WIKIDATA_COMMENT,
    source_tags: SOURCE_TAGS_COMMENT,
  },
  infrastructure: {
    subtype: "Infrastructure subtype (transit, communication, utility, ...).",
    class: "Specific class (e.g. 'bridge', 'tower', 'pier', 'power_line').",
    level: LEVEL_COMMENT,
    height: "Height in metres (where applicable).",
    surface: SURFACE_COMMENT,
    wikidata: WIKIDATA_COMMENT,
    source_tags: SOURCE_TAGS_COMMENT,
  },
  bathymetry: {
    depth: "Depth below surface level in metres (positive downward).",
    cartography: CARTOGRAPHY_COMMENT,
  },
};

// ---------------------------------------------------------------------------
// GERS datasets. These carry none of the feature columns above (no geometry, no
// names, no sources), so they get their own map rather than layering onto the
// themed defaults.
// ---------------------------------------------------------------------------

const GERS_ID_COMMENT =
  "GERS identifier (UUID v4) — the stable id Overture keeps constant for a " +
  "real-world entity across releases. Join it to the matching theme table's `id`.";

const GERS_BBOX_COMMENT =
  "Axis-aligned bounding box struct {xmin, xmax, ymin, ymax}, each a DOUBLE in " +
  "degrees (WGS84 lon/lat). Filter on these for a spatial window when you are " +
  "not looking a specific `id` up.";

export const GERS_COLUMN_COMMENTS: Record<string, Record<string, string>> = {
  registry: {
    id: GERS_ID_COMMENT,
    version: "Current version number of the entity, incremented when it changes.",
    first_seen: "Release in which this id first appeared (e.g. '2025-06-25.0').",
    last_seen:
      "Most recent release containing this id. An id whose last_seen is older " +
      "than the current release has been retired.",
    last_changed: "Release in which the entity last changed, sourced from the changelog.",
    path:
      "Relative path to the feature within the release data, e.g. " +
      "'theme=places/type=place'. NULL for retired ids that are no longer in any " +
      "release — the registry keeps them so a stale id can still be resolved.",
    bbox: GERS_BBOX_COMMENT,
  },
  changelog: {
    id: GERS_ID_COMMENT,
    bbox: GERS_BBOX_COMMENT,
    columns_changed:
      "Names of the columns that differ from the previous release. Empty or null " +
      "unless change_type = 'data_changed'.",
    change_type:
      "How the entity changed relative to the previous release: 'added' (new), " +
      "'removed' (gone), 'data_changed' (geometry or properties differ), or " +
      "'unchanged'. Hive-partition column — filtering on it prunes whole " +
      "directories, and 'unchanged' is by far the largest partition.",
    theme: "Overture theme the entity belongs to. Hive-partition column.",
    type: "Overture feature type the entity belongs to. Hive-partition column.",
  },
  bridge: {
    id: GERS_ID_COMMENT,
    record_id:
      "The feature's id in the upstream source dataset — an OSM element id, an " +
      "Esri feature id, and so on. Use it to go from a source record to its GERS " +
      "id, or the reverse.",
    update_time: "When the source record was last updated.",
    resource: "The provider resource (sub-dataset) the source record came from.",
    version: "The provider's version of the source data.",
    between:
      "For a linearly-referenced match, the [start, end] position ratio in [0, 1] " +
      "along the Overture feature that the source record corresponds to.",
    dataset_between:
      "The matching [start, end] position ratio in [0, 1] along the *source* " +
      "feature. Pairs with `between` to describe a partial-geometry match.",
    dataset:
      "Upstream source dataset display name (OpenStreetMap, Esri Community Maps, " +
      "Meta Places, PinMeTo, ...). The Hive-partition column before 2026-08-19.0; " +
      "superseded by `provider`.",
    provider:
      "Upstream source provider short name (osm, esri, meta, pinmeto, ...). " +
      "Hive-partition column from 2026-08-19.0.",
    theme: "Overture theme the entity belongs to. Hive-partition column.",
    type: "Overture feature type the entity belongs to. Hive-partition column.",
  },
};

/** Merge common, geometry, and per-type column comments for one table. */
export function columnCommentsFor(
  featureType: string,
  geometryShape: string,
): Record<string, string> {
  return {
    ...COMMON_COLUMN_COMMENTS,
    geometry: geometryComment(geometryShape),
    ...(TYPE_COLUMN_COMMENTS[featureType] ?? {}),
  };
}

/**
 * Trim `columnCommentsFor()` down to the columns that actually exist in the
 * introspected parquet schema. The comment maps above declare more keys than
 * any single type carries (shared dictionaries / forward-compat), so filter to
 * what's present rather than advertising comments for absent columns.
 */
export function columnCommentsForSchema(
  presentColumns: Iterable<string>,
  featureType: string,
  geometryShape: string,
): Record<string, string> {
  const present = new Set(presentColumns);
  const out: Record<string, string> = {};
  for (const [col, comment] of Object.entries(columnCommentsFor(featureType, geometryShape))) {
    if (present.has(col)) out[col] = comment;
  }
  return out;
}
