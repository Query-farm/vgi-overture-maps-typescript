// VGI catalog for the Overture Maps worker.
//
// The worker proxies **no data**. Overture is distributed as GeoParquet on a
// public S3 bucket, and the *client's* DuckDB already has everything needed to
// read it efficiently. So this is a pure metadata layer: a catalog of Tables
// (one per Overture type, grouped into theme schemas) plus a generic table
// macro. Each Table delegates its scan to client-side `read_parquet` via
// `tableScanFunctionGet`, so the parquet read happens on the caller's DuckDB
// with native GeoParquet `bbox` row-group pruning.
//
// Attach with:
//   ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts');
//   ATTACH 'overture' (TYPE vgi, LOCATION 'https://vgi-overture.fly.dev');

// Value imports come from the workerd-safe facade (which resolves the flechette
// Arrow backend under the workerd export condition) so this module — shared by
// the stdio, HTTP, and Cloudflare entries — bundles for the edge. Type-only
// imports are erased at build time, so those come from the root entry, which
// carries the full descriptor surface.
import {
  batchFromColumns,
  bool,
  field,
  ReadOnlyCatalogInterface,
  schema as arrowSchema,
  serializeBatch,
  utf8,
  type AttachOpaqueData,
  type CatalogAttachResult,
  type CatalogInfo,
  type TransactionOpaqueData,
  constraintRecord,
  type VgiSchema,
} from "vgi/worker-cf";
import type {
  CatalogDescriptor,
  ForeignKeyDef,
  MacroDescriptor,
  SchemaDescriptor,
  TableDescriptor,
} from "vgi";

import {
  columnCommentsForSchema,
  GERS_COLUMN_COMMENTS,
} from "./column-comments.js";
import {
  CATALOG_TAGS,
  gersMacroTags,
  macroTags,
  SCHEMA_TAGS,
  schemaDiscoveryTags,
  TABLE_TAGS,
  tableDiscoveryTags,
} from "./metadata.js";
import {
  BBOX_REQUIRED_FILTERS,
  BRIDGE_PROVIDER_LAYOUT_RELEASE,
  CATALOG_NAME,
  datasetUrl,
  DEFAULT_SCHEMA,
  GERS_SCHEMA,
  type GersTable,
  GIT_COMMIT,
  OVERTURE_RELEASE,
  S3_RELEASE_BASE,
  SCHEMA_COMMENTS,
  THEME_TYPES,
} from "./overture.js";
import { getSchema } from "./schemas.js";
import {
  overtureResultColumns,
  overtureSemanticTags,
  SEMANTIC_CATALOG_ID,
} from "./semantic.js";

const SOURCE_URL = "https://github.com/Query-farm/vgi-overture-maps-typescript";

// Declared foreign keys for the documented join paths (vgi-lint VGI808):
// building_part.building_id -> building.id and division_area.division_id ->
// division.id. The referenced table lives in another theme schema, so each
// carries `referencedSchemaPath` to resolve catalog-wide.
const FOREIGN_KEYS: Record<string, ForeignKeyDef[]> = {
  building_part: [
    {
      columns: ["building_id"],
      referencedTable: "building",
      referencedColumns: ["id"],
      referencedSchemaPath: ["buildings"],
    },
  ],
  division_area: [
    {
      columns: ["division_id"],
      referencedTable: "division",
      referencedColumns: ["id"],
      referencedSchemaPath: ["divisions"],
    },
  ],
};

/**
 * `columns` with every NOT NULL / primary-key column marked non-nullable: the
 * extension requires Arrow nullability to agree exactly with the records.
 */
function requireColumns(columns: VgiSchema, required: readonly string[]): VgiSchema {
  if (required.length === 0) return columns;
  return arrowSchema(
    columns.fields.map((f) =>
      required.includes(f.name) ? field(f.name, f.type, false, f.metadata) : f,
    ),
  );
}

/**
 * Canonical constraint records for one table. These are Overture's documented
 * guarantees (GERS ids are unique per release; every feature carries id,
 * geometry and bbox), stated by this worker as ENFORCED + ALL_ROWS: nothing
 * writes to the catalog, so they hold for every row a scan can return.
 */
function tableConstraints(
  schema: string,
  table: string,
  keys: { primaryKey?: string[]; notNull?: string[]; foreignKey?: ForeignKeyDef[] },
): Uint8Array[] {
  const base = {
    schemaPath: [schema],
    table,
    enforcement: "ENFORCED",
    validation: "ALL_ROWS",
  } as const;
  const records: Uint8Array[] = [];
  if (keys.primaryKey)
    records.push(constraintRecord({ ...base, id: `${table}.pk`, kind: "PRIMARY_KEY", columns: keys.primaryKey.map((c) => [c]) }));
  for (const col of keys.notNull ?? [])
    records.push(constraintRecord({ ...base, id: `${table}.${col}.not_null`, kind: "NOT_NULL", columns: [[col]] }));
  for (const fk of keys.foreignKey ?? [])
    records.push(constraintRecord({
      ...base,
      id: `${table}.${fk.columns.join("_")}.fk`,
      kind: "FOREIGN_KEY",
      columns: fk.columns.map((c) => [c]),
      references: {
        schemaPath: fk.referencedSchemaPath ?? [schema],
        table: fk.referencedTable,
        columns: fk.referencedColumns.map((c) => [c]),
        constraintId: `${fk.referencedTable}.pk`,
      },
    }));
  return records;
}

/**
 * A VGI Table for one Overture type. The scan delegates to `read_parquet` (see
 * `OvertureCatalog.tableScanFunctionGet`); `requiredFilters` enforces the
 * four-corner bbox filter at bind/optimize time.
 */
function overtureTable(
  theme: string,
  featureType: string,
  comment: string,
  geometryShape: string,
  release: string,
): TableDescriptor {
  const frozen = getSchema(theme, featureType, release);
  const present = new Set(frozen.fields.map((f) => f.name));

  // Every Overture feature carries a stable GERS `id` that uniquely identifies
  // the row — declare it as the primary key so agents know each row's identity
  // (vgi-lint VGI807). Guarded on the introspected schema for forward-compat.
  const primaryKey = present.has("id") ? ["id"] : undefined;
  // Every Overture feature always carries id, geometry, and the four-corner
  // bbox — declare them NOT NULL so agents know they are always populated
  // (vgi-lint VGI804). Guarded on the introspected schema for forward-compat.
  const notNull = ["id", "geometry", "bbox"].filter((c) => present.has(c));
  const columns = requireColumns(frozen, notNull);
  const columnComments = columnCommentsForSchema(
    present,
    featureType,
    geometryShape,
  );

  return {
    name: featureType,
    columns,
    columnComments,
    requiredFilters: BBOX_REQUIRED_FILTERS,
    constraints: tableConstraints(theme, featureType, {
      primaryKey,
      notNull,
      foreignKey: FOREIGN_KEYS[featureType],
    }),
    tags: {
      ...tableDiscoveryTags(theme, featureType),
      ...(TABLE_TAGS[featureType] ?? {}),
      ...overtureSemanticTags(
        theme,
        featureType,
        comment,
        columns.fields,
        columnComments,
      ),
    },
    comment:
      `${comment} Requires WHERE filters on all four bbox corners ` +
      "(bbox.xmin, bbox.xmax, bbox.ymin, bbox.ymax) — un-filtered scans " +
      "are rejected by the VGI optimizer extension to prevent full-bucket reads.",
  };
}

// ---------------------------------------------------------------------------
// GERS tables
//
// The filter specs are the interesting part. requiredFilters is CNF — an AND of
// OR-groups — so "an id lookup OR a spatial window" is expressible directly
// rather than as an either/or the worker would have to police itself:
//
//   [[["id"],["bbox","xmin"]], [["id"],["bbox","xmax"]], [["id"],["bbox","ymin"]], [["id"],["bbox","ymax"]]]
//   == (id ∨ xmin) ∧ (id ∨ xmax) ∧ (id ∨ ymin) ∧ (id ∨ ymax)
//
// Filter on `id` and all four groups are satisfied at once; otherwise you owe
// all four corners. Either way a full scan is rejected at bind time.
//
// Bridge files carry no bbox column at all, so they can't use that shape —
// they require `id` or `record_id`, which is exactly the lookup the dataset
// exists to serve in both directions.
// ---------------------------------------------------------------------------

const GERS_ID_OR_BBOX: string[][][] = [
  [["id"], ["bbox", "xmin"]],
  [["id"], ["bbox", "xmax"]],
  [["id"], ["bbox", "ymin"]],
  [["id"], ["bbox", "ymax"]],
];

const GERS_TABLE_DEFS: Array<{
  name: GersTable;
  comment: string;
  requiredFilters: string[][][];
  /** Only the registry is a true one-row-per-id table. */
  primaryKey?: string[];
}> = [
  {
    name: "registry",
    comment:
      "Every GERS id Overture has ever published, with its lifecycle (first_seen, " +
      "last_seen, last_changed) and the release path it lives at. Not " +
      "release-versioned — one global table updated in place. Requires a filter on " +
      "`id` or on all four bbox corners.",
    requiredFilters: GERS_ID_OR_BBOX,
    primaryKey: ["id"],
  },
  {
    name: "changelog",
    comment:
      "Per-release entity diff: added / removed / data_changed / unchanged, with the " +
      "columns that changed. change_type, theme and type are Hive partitions — " +
      "filter change_type, the 'unchanged' partition dominates. Requires a filter on " +
      "`id` or on all four bbox corners.",
    requiredFilters: GERS_ID_OR_BBOX,
    // One release classifies each entity exactly once, so `id` is unique here —
    // Overture documents a unique index on it.
    primaryKey: ["id"],
  },
];

/** The three GERS tables, as descriptors. */
function gersTables(release: string): TableDescriptor[] {
  return GERS_TABLE_DEFS.map((def) => {
    const frozen = getSchema(GERS_SCHEMA, def.name, release);
    const present = new Set(frozen.fields.map((f) => f.name));
    const notNull = ["id"].filter((c) => present.has(c));
    const columns = requireColumns(frozen, notNull);
    const columnComments = Object.fromEntries(
      Object.entries(GERS_COLUMN_COMMENTS[def.name] ?? {}).filter(([col]) =>
        present.has(col),
      ),
    );
    return {
      name: def.name,
      columns,
      columnComments,
      requiredFilters: def.requiredFilters,
      constraints: tableConstraints(GERS_SCHEMA, def.name, {
        primaryKey: def.primaryKey,
        notNull,
      }),
      tags: {
        ...tableDiscoveryTags(GERS_SCHEMA, def.name),
        ...(TABLE_TAGS[def.name] ?? {}),
        ...overtureSemanticTags(
          GERS_SCHEMA,
          def.name,
          def.comment,
          columns.fields,
          columnComments,
        ),
      },
      comment: def.comment,
    };
  });
}

/**
 * Macros for the GERS datasets that a fixed-URL table cannot serve well.
 *
 * `changelog_at(release)` exists because the retention windows differ:
 * `release/` keeps about two releases, while the changelog retains many more,
 * so this reaches history whose feature data has already been retired.
 *
 * `bridge_for(...)` exists for a different reason — see `gersBridgeUrl`. Bridge
 * files cannot be a table at all: a table's scan URL is fixed at catalog-build
 * time, so no WHERE clause can narrow it, and `requiredFilters` only *rejects*
 * queries rather than making them cheaper. Over a whole release that is 2,112
 * files whose GERS ids are random UUIDs, so statistics prune nothing and a
 * single id lookup reads every footer. Taking the partition keys as macro
 * arguments builds a one-partition glob instead — the same narrow shape the
 * themed tables use — so the cost is bounded by construction.
 */
function gersMacros(release: string): MacroDescriptor[] {
  const changelogBase = S3_RELEASE_BASE.replace("/release", "/changelog");
  const bridgeBase = S3_RELEASE_BASE.replace("/release", "/bridgefiles");
  const releaseDefault = serializeBatch(
    batchFromColumns(
      { release: [release] },
      arrowSchema([field("release", utf8(), true)]),
    ),
  );
  const changelogColumns = getSchema(GERS_SCHEMA, "changelog", release);
  const changelogComments = GERS_COLUMN_COMMENTS.changelog ?? {};

  return [
    {
      name: "changelog_at",
      macroType: "table",
      parameters: ["release"],
      parameterDocs: {
        release:
          "Overture release snapshot of the changelog to read, e.g. '2026-05-20.0'. " +
          "The changelog retains far more history than the feature releases do, so " +
          "older values keep resolving after the matching release data is retired.",
      },
      definition:
        `SELECT * FROM read_parquet('${changelogBase}/' || release || '/**/*.parquet', ` +
        "hive_partitioning := true)",
      comment:
        "Read the GERS changelog for any published release. The escape hatch with NO " +
        "required filters — use it to reach history older than the catalog's pinned " +
        "release, and mind the bytes you read.",
      tags: {
        ...gersMacroTags("changelog_at", "changelog"),
        ...overtureSemanticTags(
          GERS_SCHEMA,
          "changelog",
          "GERS changes for a caller-selected historical Overture release.",
          changelogColumns.fields,
          changelogComments,
          {
            entityId: "historical_changelog",
            sourceArguments: [
              { argument: "release", parameter: "release", required: true },
            ],
          },
        ),
        "vgi.result_columns_schema": overtureResultColumns(
          changelogColumns.fields,
          changelogComments,
        ),
      },
    },
    {
      name: "bridge_for",
      macroType: "table",
      parameters: ["provider", "theme", "feature_type", "release"],
      parameterDefaultValues: releaseDefault,
      parameterDocs: {
        provider:
          "Upstream source provider, exactly as Overture spells it in the " +
          "bridge-file partition path, e.g. 'osm' for OpenStreetMap. Required: it " +
          "selects the partition, which is what keeps the read bounded. Releases " +
          `before ${BRIDGE_PROVIDER_LAYOUT_RELEASE} were partitioned by dataset display ` +
          "name instead (e.g. 'OpenStreetMap'); pass that spelling for those releases.",
        theme:
          "Overture theme of the bridged features, e.g. 'buildings'. Matches a " +
          "catalog schema name; not every theme is bridged by every provider.",
        feature_type:
          "Feature type within the theme, e.g. 'building'. Named feature_type " +
          "because type is a reserved word.",
        release:
          "Overture release snapshot; defaults to the catalog's current release. " +
          "Bridge files retain far more history than the feature releases do.",
      },
      definition:
        `SELECT * FROM read_parquet('${bridgeBase}/' || release || ` +
        `CASE WHEN release >= '${BRIDGE_PROVIDER_LAYOUT_RELEASE}' THEN '/provider=' ELSE '/dataset=' END || provider || ` +
        "'/theme=' || theme || '/type=' || feature_type || '/*')",
      comment:
        "Crosswalk between a GERS id and the source records it was built from. Takes " +
        "the provider/theme/type partition as arguments so the read stays scoped to one " +
        "partition — bridge files are not a table precisely because a fixed URL would " +
        "force a 2,112-file scan for a single id lookup. Even scoped, a partition is " +
        "96 files whose row-group statistics for `id` span the whole `UUID` space, so " +
        "nothing prunes and a lookup decompresses the partition — expect minutes from " +
        "outside us-west-2. Filtering on `record_id` is cheaper (it is partially " +
        "clustered), so prefer the source-record-to-GERS-id direction. An escape " +
        "hatch: it promises reach, not speed.",
      tags: gersMacroTags("bridge_for", "bridge files"),
    },
  ];
}

/**
 * Generic table macro: `overture_read(theme, feature_type[, release])`.
 *
 * Binds lazily (only when called), so it incurs no attach-time cost and lets
 * callers reach any theme/type or a non-default release without re-attaching:
 *
 *   SELECT * FROM overture.main.overture_read('buildings', 'building') WHERE ...;
 *   SELECT * FROM overture.main.overture_read('places', 'place', '2026-04-23.0');
 */
function overtureReadMacro(release: string): MacroDescriptor {
  // The trailing `release` parameter defaults to the catalog's release, encoded
  // as a one-row batch keyed by parameter name (the wire shape the extension's
  // macro registration expects).
  const parameterDefaultValues = serializeBatch(
    batchFromColumns(
      { release: [release] },
      arrowSchema([field("release", utf8(), true)]),
    ),
  );

  return {
    name: "overture_read",
    macroType: "table",
    parameters: ["theme", "feature_type", "release"],
    parameterDefaultValues,
    // Per-parameter docs (vgi-lint VGI312). Accurate Overture semantics; each
    // avoids merely restating the VARCHAR type (VGI313). The theme/type value
    // sets are the catalog's own schema and table names — discoverable by
    // listing the catalog — so the docs point there rather than inlining a
    // closed value list (a macro parameter cannot carry machine-readable
    // choices, and an inline enumeration would trip VGI317).
    parameterDocs: {
      theme:
        "Overture theme partition to read — the theme=<theme> directory in " +
        "S3. Matches a catalog schema name; list the catalog's schemas to " +
        "see the available themes.",
      feature_type:
        "Feature type within the theme — the type=<feature_type> directory " +
        "in S3. Each theme's types are the table names in that theme's " +
        "schema; list a schema to discover them. Named feature_type because " +
        "type is a reserved word.",
      release:
        "Overture release snapshot to read; defaults to the catalog's " +
        "current release. Overture publishes monthly and retires releases " +
        "after roughly two months, so an old value may no longer resolve.",
    },
    definition:
      "SELECT * FROM read_parquet(" +
      `'${S3_RELEASE_BASE}/' || release || ` +
      "'/theme=' || theme || '/type=' || feature_type || '/*')",
    comment:
      "Read any Overture theme/type as a table, optionally pinned to a " +
      "specific release. The escape hatch with NO four-corner bbox " +
      "enforcement — use it for aggregate counts, schema introspection, or a " +
      "non-default release; it can read the whole Overture bucket, so mind " +
      "the bytes you read.",
    tags: macroTags(release),
  };
}

/** Build the Overture catalog with every theme/type table pinned to `release`. */
export function buildCatalog(
  release: string = OVERTURE_RELEASE,
): CatalogDescriptor {
  const schemas: SchemaDescriptor[] = Object.entries(THEME_TYPES).map(
    ([theme, types]) => ({
      name: theme,
      comment: SCHEMA_COMMENTS[theme],
      tags: { ...schemaDiscoveryTags(theme), ...(SCHEMA_TAGS[theme] ?? {}) },
      tables: types.map((t) =>
        overtureTable(theme, t.type, t.comment, t.geometry, release),
      ),
    }),
  );

  schemas.push({
    name: GERS_SCHEMA,
    comment:
      "GERS (Global Entity Reference System): stable entity ids, their lifecycle " +
      "across releases, and the crosswalk back to source records. Identity and " +
      "provenance only — no geometry or feature data.",
    tags: {
      ...schemaDiscoveryTags(GERS_SCHEMA),
      ...(SCHEMA_TAGS[GERS_SCHEMA] ?? {}),
    },
    tables: gersTables(release),
    macros: gersMacros(release),
  });

  schemas.push({
    name: "main",
    comment: "Generic Overture readers spanning all themes/types.",
    tags: { ...schemaDiscoveryTags("main"), ...(SCHEMA_TAGS.main ?? {}) },
    macros: [overtureReadMacro(release)],
  });

  return {
    name: CATALOG_NAME,
    defaultSchema: DEFAULT_SCHEMA,
    comment:
      "Overture Maps open map data (addresses, base layers, buildings, " +
      "administrative divisions, places, transportation) as SQL tables, " +
      "grouped one schema per theme. The worker ships only metadata — scans " +
      "delegate to the client's read_parquet against public GeoParquet on S3.",
    sourceUrl: SOURCE_URL,
    // Reflect the actually-served release on the catalog tags (the rest of
    // CATALOG_TAGS is release-independent).
    tags: {
      ...CATALOG_TAGS,
      release,
      "vgi.semantic_catalog": JSON.stringify({
        catalog_id: SEMANTIC_CATALOG_ID,
        binding_key: "overture_maps",
        title: "Overture Maps",
        description:
          "Release-pinned Overture Maps features and GERS lifecycle records for bounded geospatial analysis.",
      }),
    },
    schemas,
  };
}

/** The catalog descriptor for the resolved `OVERTURE_RELEASE`. */
export const overtureCatalog: CatalogDescriptor = buildCatalog();

/**
 * Overture catalog interface: advertises the Overture release as the resolved
 * data version, and delegates every table scan to the client's `read_parquet`.
 */
export class OvertureCatalog extends ReadOnlyCatalogInterface {
  override catalogsInfo(): CatalogInfo[] {
    // NB: `data_version_spec` is a *semver range* the catalog serves, so we
    // leave it unset — an Overture release is a date-stamped snapshot
    // (e.g. "2026-06-17.0"), not a semver version. The exact served snapshot is
    // surfaced as the catalog's `release` tag and echoed back from `attach()`
    // as `resolved_data_version`.
    return super.catalogsInfo().map((info) => ({
      ...info,
      implementation_version: GIT_COMMIT,
      data_version_spec: null,
      source_url: SOURCE_URL,
    }));
  }

  override attach(
    name: string,
    options?: Record<string, unknown>,
    dataVersionSpec?: string | null,
    implementationVersion?: string | null,
    clientCapabilities?: Uint8Array | null,
  ): CatalogAttachResult | Promise<CatalogAttachResult> {
    const resolve = (base: CatalogAttachResult): CatalogAttachResult => ({
      ...base,
      resolved_data_version: OVERTURE_RELEASE,
      resolved_implementation_version: GIT_COMMIT,
    });
    const base = super.attach(
      name,
      options,
      dataVersionSpec,
      implementationVersion,
      clientCapabilities,
    );
    return base instanceof Promise ? base.then(resolve) : resolve(base);
  }

  /**
   * Delegate every table scan to client-side `read_parquet`.
   *
   * `schemaPath` carries the Overture theme; `name` carries the type. We return
   * the built-in `read_parquet` function with the type's S3 glob as its single
   * positional argument — the VGI extension then eagerly binds the native
   * parquet reader (with GeoParquet bbox row-group pruning) and, after
   * `VgiRequiredFiltersOptimizer` enforces `requiredFilters` and swaps out the
   * placeholder marker, the plan is exactly what `SELECT * FROM read_parquet(…)`
   * would have produced. No worker round-trips, no proxied bytes.
   */
  override tableScanFunctionGet(
    _attachOpaqueData: AttachOpaqueData,
    schemaPath: string[],
    name: string,
    atUnit?: string,
    _atValue?: string,
    _transactionOpaqueData?: TransactionOpaqueData,
  ): unknown {
    const schemaName = schemaPath.length === 1 ? schemaPath[0]! : schemaPath.join(".");
    if (atUnit) {
      throw new Error(
        `Table 'overture.${schemaName}.${name}' does not support time travel.`,
      );
    }
    // For the themed data the schema name *is* the Overture theme; the `gers`
    // schema resolves through the same dataset registry. `main` holds only
    // macros, so nothing there ever reaches this path.
    const url = datasetUrl(schemaName, name, OVERTURE_RELEASE);
    if (url === null) {
      throw new Error(`Unknown Overture table: overture.${schemaName}.${name}`);
    }

    // Positional arguments ride in a one-row batch keyed `arg_<index>` — the
    // wire shape `decodeScanFunctionResult` expects. The GERS changelog and
    // bridge globs need `hive_partitioning` stated explicitly: their partition
    // keys sit below a `**` wildcard, and unlike the themed `theme=/type=`
    // globs that is not reliably auto-detected. It is passed as a named
    // argument (bare column name, not `arg_<n>`).
    const needsHive =
      schemaName.toLowerCase() === GERS_SCHEMA &&
      name.toLowerCase() !== "registry";
    const args = needsHive
      ? serializeBatch(
          batchFromColumns(
            { arg_0: [url], hive_partitioning: [true] },
            arrowSchema([
              field("arg_0", utf8(), true),
              field("hive_partitioning", bool(), true),
            ]),
          ),
        )
      : serializeBatch(
          batchFromColumns(
            { arg_0: [url] },
            arrowSchema([field("arg_0", utf8(), true)]),
          ),
        );
    return {
      function_name: "read_parquet",
      arguments: args,
      required_extensions: ["parquet", "httpfs"],
    };
  }
}
