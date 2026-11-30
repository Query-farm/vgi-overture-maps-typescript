// Unit tests for the Overture catalog — offline by design (the frozen-schema
// manifest is a build-time import, so nothing here touches the network).
//
// These assert the *shape* of the catalog: the theme→types map, that every
// table's columns came through the manifest, that every table declares the
// four-corner bbox requirement, that scan delegation returns the right
// read_parquet ScanFunctionResult, that the overture_read macro's signature and
// default release are correct, and that the interface advertises the release as
// a resolved data version rather than a semver spec.

import { describe, expect, test } from "bun:test";
import {
  deserializeBatch,
  deserializeSchema,
  FunctionRegistry,
  type MacroInfo,
  readConstraintRecord,
  type TableInfo,
} from "vgi";

import {
  buildCatalog,
  overtureCatalog,
  OvertureCatalog,
} from "../src/catalog.js";
import { AMS_BBOX } from "../src/metadata.js";
import {
  allDatasets,
  allThemeTypes,
  DEFAULT_OVERTURE_RELEASE,
  GERS_SCHEMA,
  OVERTURE_RELEASE,
  THEME_TYPES,
} from "../src/overture.js";
import { FROZEN_RELEASE, frozenKeys, getSchema } from "../src/schemas.js";

const THEMES = Object.keys(THEME_TYPES);

function newInterface(): OvertureCatalog {
  return new OvertureCatalog(overtureCatalog, new FunctionRegistry());
}

/** Attach and return the interface plus its attach_opaque_data handle. */
async function attached(): Promise<{
  iface: OvertureCatalog;
  handle: Uint8Array;
}> {
  const iface = newInterface();
  const result = await iface.attach(overtureCatalog.name);
  return { iface, handle: result.attach_opaque_data };
}

/** Every table in the catalog, as served TableInfo records. */
async function allTables(): Promise<
  Array<{ schema: string; table: TableInfo }>
> {
  const { iface, handle } = await attached();
  const out: Array<{ schema: string; table: TableInfo }> = [];
  for (const schema of overtureCatalog.schemas) {
    for (const table of await iface.schemaContentsTables(handle, [schema.name!])) {
      out.push({ schema: schema.name!, table });
    }
  }
  return out;
}

/** Only the themed feature tables — excludes the GERS identity tables, which
 *  carry no geometry and none of the feature columns. */
async function themedTables(): Promise<
  Array<{ schema: string; table: TableInfo }>
> {
  return (await allTables()).filter((t) => t.schema !== GERS_SCHEMA);
}

/** Only the GERS tables. */
async function gersOnlyTables(): Promise<
  Array<{ schema: string; table: TableInfo }>
> {
  return (await allTables()).filter((t) => t.schema === GERS_SCHEMA);
}

/** Decode a served table's column names. */
/** A served table's canonical constraint records, decoded. */
function constraints(table: TableInfo) {
  return table.constraints.map(readConstraintRecord);
}

/** Column paths of a table's constraints of one kind. */
function constraintColumns(table: TableInfo, kind: string): string[][][] {
  return constraints(table)
    .filter((c) => c.kind === kind)
    .map((c) => c.columns);
}

/** A discovery macro's single overload: parameter names, definition, defaults. */
function overload(macro: MacroInfo) {
  expect(macro.overloads).toHaveLength(1);
  const o = macro.overloads[0]!;
  return {
    parameters: o.parameters.map((p) => p.name),
    definition: o.definition,
    defaultOf: (name: string) => {
      const value = o.parameters.find((p) => p.name === name)!.default_value!;
      return deserializeBatch(value).getChild(name)!.get(0);
    },
  };
}

function columnNames(table: TableInfo): string[] {
  return deserializeSchema(table.columns).fields.map((f) => f.name);
}

/** Decode a served table's per-column comments (Arrow field metadata). */
function columnComments(table: TableInfo): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of deserializeSchema(table.columns).fields) {
    const comment = f.metadata?.get("comment");
    if (comment) out[f.name] = comment;
  }
  return out;
}

// ---------------------------------------------------------------------------

describe("catalog shape", () => {
  test("catalog identity", () => {
    expect(overtureCatalog.name).toBe("overture");
    expect(overtureCatalog.defaultSchema).toBe("places");
  });

  test("one schema per theme, plus gers and main", () => {
    expect(overtureCatalog.schemas.map((s) => s.name)).toEqual([
      ...THEMES,
      GERS_SCHEMA,
      "main",
    ]);
  });

  test("each theme schema holds exactly its declared types", () => {
    for (const [theme, types] of Object.entries(THEME_TYPES)) {
      const schema = overtureCatalog.schemas.find((s) => s.name === theme)!;
      expect(schema.tables?.map((t) => t.name)).toEqual(
        types.map((t) => t.type),
      );
    }
  });

  test("15 themed tables plus 2 GERS tables", () => {
    const total = overtureCatalog.schemas.reduce(
      (n, s) => n + (s.tables?.length ?? 0),
      0,
    );
    expect(total).toBe(17);
    expect(allThemeTypes()).toHaveLength(15);
    // Bridge files are a macro, not a table — see gersBridgeUrl for why.
    const gers = overtureCatalog.schemas.find((s) => s.name === GERS_SCHEMA)!;
    expect(gers.tables?.map((t) => t.name)).toEqual(["registry", "changelog"]);
    expect(gers.macros?.map((m) => m.name)).toEqual([
      "changelog_at",
      "bridge_for",
    ]);
  });

  test("no views anywhere — every Overture type is a Table, not a View", () => {
    for (const schema of overtureCatalog.schemas) {
      expect(schema.views ?? []).toHaveLength(0);
    }
  });

  test("main schema holds only the overture_read macro", () => {
    const main = overtureCatalog.schemas.find((s) => s.name === "main")!;
    expect(main.tables ?? []).toHaveLength(0);
    expect(main.macros?.map((m) => m.name)).toEqual(["overture_read"]);
  });
});

describe("frozen schemas", () => {
  test("manifest covers exactly the declared datasets", () => {
    expect(frozenKeys().sort()).toEqual(
      allDatasets(OVERTURE_RELEASE)
        .map((d) => d.key)
        .sort(),
    );
  });

  test("manifest is pinned to the default release", () => {
    expect(FROZEN_RELEASE).toBe(DEFAULT_OVERTURE_RELEASE);
  });

  test("every table's columns come from the manifest", async () => {
    for (const { schema, table } of await allTables()) {
      const expected = getSchema(
        schema,
        table.name,
        OVERTURE_RELEASE,
      ).fields.map((f) => f.name);
      expect(columnNames(table)).toEqual(expected);
    }
  });

  test("geometry is tagged geoarrow.wkb so it binds as GEOMETRY('OGC:CRS84')", async () => {
    for (const { table } of await themedTables()) {
      const geometry = deserializeSchema(table.columns).fields.find(
        (f) => f.name === "geometry",
      );
      expect(geometry).toBeDefined();
      expect(geometry!.metadata?.get("ARROW:extension:name")).toBe(
        "geoarrow.wkb",
      );
      expect(geometry!.metadata?.get("ARROW:extension:metadata")).toBe(
        '{"crs":"OGC:CRS84"}',
      );
    }
  });

  test("theme/type Hive columns are last, matching read_parquet's output order", async () => {
    // The catalog-declared shape must match what the native read_parquet bind
    // emits, or the column_ids / table_filters indices FilterPushdown installs
    // against the marker mis-resolve when the optimizer swaps in the real scan.
    for (const { table } of await themedTables()) {
      expect(columnNames(table).slice(-2)).toEqual(["theme", "type"]);
    }
  });
});

describe("required filters", () => {
  test("every themed table declares all four bbox corners", async () => {
    for (const { table } of await themedTables()) {
      expect(table.required_filters).toEqual([
        [["bbox", "xmin"]],
        [["bbox", "xmax"]],
        [["bbox", "ymin"]],
        [["bbox", "ymax"]],
      ]);
    }
  });

  test("every required-filter path names a real column", async () => {
    for (const { table } of await allTables()) {
      const names = new Set(columnNames(table));
      for (const group of table.required_filters) {
        for (const path of group)
          expect(names.has(path[0]!)).toBe(true);
      }
    }
  });

  test("the macro is the escape hatch — macros carry no required filters", async () => {
    const { iface, handle } = await attached();
    const macros = iface.schemaContentsMacros(handle, ["main"], "TABLE_MACRO");
    expect(macros).toHaveLength(1);
    expect(macros[0]).not.toHaveProperty("required_filters");
  });
});

describe("constraints", () => {
  test("id is the primary key and id/geometry/bbox are NOT NULL", async () => {
    for (const { table } of await themedTables()) {
      const names = columnNames(table);
      expect(names).toContain("id");
      expect(constraintColumns(table, "PRIMARY_KEY")).toEqual([[["id"]]]);
      expect(constraintColumns(table, "NOT_NULL").map((c) => c[0]![0]).sort()).toEqual([
        "bbox",
        "geometry",
        "id",
      ]);
      // Overture's guarantees, attested by the worker: nothing writes here.
      for (const c of constraints(table)) {
        expect(c.enforcement).toBe("ENFORCED");
        expect(c.validation).toBe("ALL_ROWS");
      }
    }
  });

  test("the documented join paths are declared as foreign keys", async () => {
    const { iface, handle } = await attached();
    const buildings = await iface.schemaContentsTables(handle, ["buildings"]);
    const divisions = await iface.schemaContentsTables(handle, ["divisions"]);
    const fks = (t: TableInfo) =>
      constraints(t).filter((c) => c.kind === "FOREIGN_KEY");
    expect(
      fks(buildings.find((t) => t.name === "building_part")!),
    ).toMatchObject([
      {
        columns: [["building_id"]],
        references: {
          schemaPath: ["buildings"],
          table: "building",
          columns: [["id"]],
          constraintId: "building.pk",
        },
      },
    ]);
    expect(
      fks(divisions.find((t) => t.name === "division_area")!),
    ).toMatchObject([
      {
        columns: [["division_id"]],
        references: {
          schemaPath: ["divisions"],
          table: "division",
          constraintId: "division.pk",
        },
      },
    ]);
    // Tables without a documented join path declare none.
    expect(fks(buildings.find((t) => t.name === "building")!)).toHaveLength(0);
  });
});

describe("column comments", () => {
  test("every themed table carries the universal comments", async () => {
    for (const { table } of await themedTables()) {
      const comments = columnComments(table);
      for (const col of [
        "id",
        "bbox",
        "geometry",
        "version",
        "theme",
        "type",
      ]) {
        expect(comments[col]).toBeTruthy();
      }
    }
  });

  test("comments are only served for columns that exist", async () => {
    for (const { table } of await allTables()) {
      const names = new Set(columnNames(table));
      for (const col of Object.keys(columnComments(table)))
        expect(names.has(col)).toBe(true);
    }
  });

  test("the geometry comment carries the per-type shape", async () => {
    const expected: Record<string, string> = {
      place: "Point",
      building: "Polygon",
      segment: "LineString",
      connector: "Point",
      division_area: "Polygon",
      division_boundary: "LineString",
      address: "Point",
    };
    for (const { table } of await allTables()) {
      const shape = expected[table.name];
      if (!shape) continue;
      expect(columnComments(table).geometry).toStartWith(`${shape} geometry`);
    }
  });

  test("id documents GERS", async () => {
    for (const { table } of await themedTables()) {
      expect(columnComments(table).id).toContain("GERS");
    }
  });

  test("per-type comments land on their own table", async () => {
    const { iface, handle } = await attached();
    const byName = async (schema: string, name: string) =>
      columnComments(
        (await iface.schemaContentsTables(handle, [schema])).find(
          (t) => t.name === name,
        )!,
      );

    const place = await byName("places", "place");
    expect(place.confidence).toContain("[0, 1]");
    expect(place.operating_status).toContain("permanently_closed");

    const building = await byName("buildings", "building");
    expect(building.height).toContain("metres");
    expect(building.num_floors).toBeTruthy();

    const segment = await byName("transportation", "segment");
    expect(segment.road_flags).toBeTruthy();
    expect(segment.connectors).toContain("connector");
  });
});

describe("metadata tags", () => {
  test("catalog is described and stamps the served release", () => {
    const tags = overtureCatalog.tags!;
    expect(tags["vgi.doc_md"]).toBeTruthy();
    expect(tags["vgi.doc_llm"]).toBeTruthy();
    expect(tags.release).toBe(OVERTURE_RELEASE);
  });

  test("every schema is described and carries a category registry", () => {
    for (const schema of overtureCatalog.schemas) {
      const tags = schema.tags!;
      expect(tags["vgi.doc_md"]).toBeTruthy();
      expect(tags["vgi.doc_llm"]).toBeTruthy();
      expect(tags["vgi.title"]).toBeTruthy();
      expect(JSON.parse(tags["vgi.categories"]!).length).toBeGreaterThan(0);
    }
  });

  test("every table is described and names a category its schema declares", () => {
    for (const schema of overtureCatalog.schemas) {
      const declared = new Set(
        (
          JSON.parse(schema.tags!["vgi.categories"]!) as Array<{ name: string }>
        ).map((c) => c.name),
      );
      for (const table of schema.tables ?? []) {
        const tags = table.tags!;
        expect(tags["vgi.doc_md"]).toBeTruthy();
        expect(tags["vgi.doc_llm"]).toBeTruthy();
        expect(tags["vgi.title"]).toBeTruthy();
        expect(declared.has(tags["vgi.category"]!)).toBe(true);
      }
    }
  });

  test("every declared category has at least one member (vgi-lint VGI412)", () => {
    for (const schema of overtureCatalog.schemas) {
      const declared = (
        JSON.parse(schema.tags!["vgi.categories"]!) as Array<{ name: string }>
      ).map((c) => c.name);
      const used = new Set([
        ...(schema.tables ?? []).map((t) => t.tags!["vgi.category"]),
        ...(schema.macros ?? []).map((m) => m.tags!["vgi.category"]),
      ]);
      for (const name of declared) expect(used.has(name)).toBe(true);
    }
  });

  test("example_queries tags are valid JSON of the right shape", () => {
    const carriers = [
      overtureCatalog.tags!,
      ...overtureCatalog.schemas.map((s) => s.tags!),
      ...overtureCatalog.schemas.flatMap((s) =>
        (s.tables ?? []).map((t) => t.tags!),
      ),
      ...overtureCatalog.schemas.flatMap((s) =>
        (s.macros ?? []).map((m) => m.tags!),
      ),
    ];
    for (const tags of carriers) {
      const raw = tags["vgi.example_queries"];
      expect(raw).toBeTruthy();
      const examples = JSON.parse(raw!) as Array<{
        description: string;
        sql: string;
      }>;
      expect(examples.length).toBeGreaterThan(0);
      for (const ex of examples) {
        expect(typeof ex.description).toBe("string");
        expect(typeof ex.sql).toBe("string");
      }
    }
  });

  test("every table example constrains all four bbox corners", () => {
    // Table scans are rejected at bind time without the four-corner filter, so
    // an example missing one would fail the moment a user pasted it.
    for (const schema of overtureCatalog.schemas) {
      if (schema.name === GERS_SCHEMA) continue; // id-lookup examples are legitimate there
      for (const table of schema.tables ?? []) {
        const examples = JSON.parse(
          table.tags!["vgi.example_queries"]!,
        ) as Array<{ sql: string }>;
        for (const { sql } of examples) {
          for (const corner of [
            "bbox.xmin",
            "bbox.xmax",
            "bbox.ymin",
            "bbox.ymax",
          ]) {
            expect(sql).toContain(corner);
          }
        }
      }
    }
  });

  test("keywords tags are JSON arrays, not comma-separated strings", () => {
    const carriers = [
      overtureCatalog.tags!,
      ...overtureCatalog.schemas.map((s) => s.tags!),
      ...overtureCatalog.schemas.flatMap((s) =>
        (s.tables ?? []).map((t) => t.tags!),
      ),
    ];
    for (const tags of carriers) {
      expect(Array.isArray(JSON.parse(tags["vgi.keywords"]!))).toBe(true);
    }
  });

  test("agent test tasks publish prompts without private grader fields", () => {
    const tasks = JSON.parse(
      overtureCatalog.tags!["vgi.agent_test_tasks"]!,
    ) as Array<{
      name: string;
      prompt: string;
      reference_sql?: string;
    }>;
    expect(tasks.length).toBeGreaterThan(0);
    for (const task of tasks) {
      expect(task.name).toBeTruthy();
      expect(task.prompt).toBeTruthy();
      expect(task.reference_sql).toBeUndefined();
    }
    // Names are unique — the grader keys results by name.
    expect(new Set(tasks.map((t) => t.name)).size).toBe(tasks.length);
  });

  test("the executable example reads places with a bounded scan", () => {
    const examples = JSON.parse(
      overtureCatalog.tags!["vgi.executable_examples"]!,
    ) as Array<{
      sql: string;
    }>;
    expect(examples.length).toBeGreaterThan(0);
    for (const { sql } of examples) {
      expect(sql).toContain("FROM overture.places.place");
      expect(sql).toContain(AMS_BBOX);
      expect(sql).toContain("LIMIT 1");
    }
  });
});

describe("overture_read macro", () => {
  test("signature avoids the `type` reserved word", async () => {
    const { iface, handle } = await attached();
    const macro = iface.schemaContentsMacros(handle, ["main"], "TABLE_MACRO")[0]!;
    expect(macro.name).toBe("overture_read");
    expect(overload(macro).parameters).toEqual(["theme", "feature_type", "release"]);
    expect(macro.macro_type).toBe("TABLE");
  });

  test("release defaults to the catalog's release", async () => {
    const { iface, handle } = await attached();
    const macro = iface.schemaContentsMacros(handle, ["main"], "TABLE_MACRO")[0]!;
    expect(overload(macro).defaultOf("release")).toBe(OVERTURE_RELEASE);
  });

  test("definition interpolates all three parameters", async () => {
    const { iface, handle } = await attached();
    const macro = iface.schemaContentsMacros(handle, ["main"], "TABLE_MACRO")[0]!;
    const { definition } = overload(macro);
    for (const param of ["theme", "feature_type", "release"]) {
      expect(definition).toContain(param);
    }
    expect(definition).toContain("read_parquet");
  });

  test("every parameter is documented", () => {
    const macro = overtureCatalog.schemas.find((s) => s.name === "main")!
      .macros![0]!;
    for (const param of macro.parameters)
      expect(macro.parameterDocs?.[param]).toBeTruthy();
  });
});

describe("scan delegation", () => {
  test("returns read_parquet against the type's S3 glob", async () => {
    const { iface, handle } = await attached();
    for (const { theme, type } of allThemeTypes()) {
      const result = iface.tableScanFunctionGet(handle, [theme], type) as {
        function_name: string;
        arguments: Uint8Array;
        required_extensions: string[];
      };
      expect(result.function_name).toBe("read_parquet");
      expect(result.required_extensions).toEqual(["parquet", "httpfs"]);
      const url = deserializeBatch(result.arguments).getChild("arg_0")!.get(0);
      expect(url).toBe(
        `s3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=${theme}/type=${type}/*`,
      );
    }
  });

  test("dispatch is case-insensitive", async () => {
    const { iface, handle } = await attached();
    const result = iface.tableScanFunctionGet(handle, ["PLACES"], "Place") as {
      function_name: string;
    };
    expect(result.function_name).toBe("read_parquet");
  });

  test("unknown tables are rejected", async () => {
    const { iface, handle } = await attached();
    expect(() => iface.tableScanFunctionGet(handle, ["places"], "nope")).toThrow(
      /Unknown Overture table/,
    );
    expect(() =>
      iface.tableScanFunctionGet(handle, ["main"], "overture_read"),
    ).toThrow(/Unknown Overture table/);
  });

  test("time travel is rejected", async () => {
    const { iface, handle } = await attached();
    expect(() =>
      iface.tableScanFunctionGet(handle, ["places"], "place", "version", "1"),
    ).toThrow(/does not support time travel/);
  });
});

describe("release handling", () => {
  test("an explicit release is interpolated into the macro and tags", () => {
    const pinned = buildCatalog("2026-04-23.0");
    expect(pinned.tags!.release).toBe("2026-04-23.0");
    const macro = pinned.schemas.find((s) => s.name === "main")!.macros![0]!;
    expect(macro.tags!["vgi.example_queries"]).toContain("2026-04-23.0");
  });

  test("catalogsInfo advertises the source URL and omits a semver data version", () => {
    // An Overture release is a date-stamped snapshot, not a semver version, so
    // data_version_spec (a semver *range*) stays unset; the snapshot rides on
    // the `release` tag and comes back from attach as resolved_data_version.
    const info = newInterface().catalogsInfo();
    expect(info).toHaveLength(1);
    expect(info[0]!.name).toBe("overture");
    expect(info[0]!.data_version_spec).toBeNull();
    expect(info[0]!.source_url).toContain(
      "github.com/Query-farm/vgi-overture-maps-typescript",
    );
  });

  test("attach echoes the resolved release and implementation version", async () => {
    const result = await newInterface().attach("overture");
    expect(result.resolved_data_version).toBe(OVERTURE_RELEASE);
    expect(result.resolved_implementation_version).toBeTruthy();
    expect(result.default_schema).toBe("places");
  });
});

describe("shared example bbox", () => {
  test("AMS_BBOX carries all four corners", () => {
    for (const corner of ["bbox.xmin", "bbox.xmax", "bbox.ymin", "bbox.ymax"]) {
      expect(AMS_BBOX).toContain(corner);
    }
  });
});

// ---------------------------------------------------------------------------
// GERS — identity and provenance
// ---------------------------------------------------------------------------

describe("gers schema", () => {
  test("registry and changelog require an id lookup OR a full bbox window", async () => {
    // CNF: (id ∨ xmin) ∧ (id ∨ xmax) ∧ (id ∨ ymin) ∧ (id ∨ ymax). Filtering on
    // `id` satisfies all four groups at once; otherwise all four corners are
    // owed. Either way an unbounded scan is rejected at bind time.
    for (const { table } of await gersOnlyTables()) {
      expect(table.required_filters).toEqual([
        [["id"], ["bbox", "xmin"]],
        [["id"], ["bbox", "xmax"]],
        [["id"], ["bbox", "ymin"]],
        [["id"], ["bbox", "ymax"]],
      ]);
    }
  });

  test("both GERS tables key on id", async () => {
    // The registry holds one row per id by construction; a single release's
    // changelog classifies each entity exactly once, so id is a key there too.
    for (const { table } of await gersOnlyTables()) {
      expect(constraintColumns(table, "PRIMARY_KEY")).toEqual([[["id"]]]);
    }
  });

  test("GERS tables carry no geometry — they are identity, not features", async () => {
    for (const { table } of await gersOnlyTables()) {
      expect(columnNames(table)).not.toContain("geometry");
    }
  });

  test("every GERS column is documented", async () => {
    for (const { table } of await gersOnlyTables()) {
      const comments = columnComments(table);
      for (const col of columnNames(table)) expect(comments[col]).toBeTruthy();
    }
  });

  test("registry scans the release-independent global URL", async () => {
    const { iface, handle } = await attached();
    const result = iface.tableScanFunctionGet(
      handle,
      [GERS_SCHEMA],
      "registry",
    ) as {
      function_name: string;
      arguments: Uint8Array;
    };
    expect(result.function_name).toBe("read_parquet");
    const args = deserializeBatch(result.arguments);
    // No release segment: the registry is updated in place, not versioned.
    expect(args.getChild("arg_0")!.get(0)).toBe(
      "s3://overturemaps-us-west-2/registry/*",
    );
    expect(args.getChild("hive_partitioning")).toBeNull();
  });

  test("changelog scans the pinned release with hive partitioning enabled", async () => {
    const { iface, handle } = await attached();
    const result = iface.tableScanFunctionGet(
      handle,
      [GERS_SCHEMA],
      "changelog",
    ) as {
      arguments: Uint8Array;
    };
    const args = deserializeBatch(result.arguments);
    expect(args.getChild("arg_0")!.get(0)).toBe(
      `s3://overturemaps-us-west-2/changelog/${OVERTURE_RELEASE}/**/*.parquet`,
    );
    // The partition keys sit below a `**` wildcard, which is not reliably
    // auto-detected, so it is stated explicitly.
    expect(args.getChild("hive_partitioning")!.get(0)).toBe(true);
  });

  test("bridge is not a table — a fixed scan URL could not be narrowed", async () => {
    const { iface, handle } = await attached();
    expect(() =>
      iface.tableScanFunctionGet(handle, [GERS_SCHEMA], "bridge"),
    ).toThrow(/Unknown Overture table/);
  });

  test("bridge_for takes the partition as arguments, release defaulted", async () => {
    const { iface, handle } = await attached();
    const macro = iface
      .schemaContentsMacros(handle, [GERS_SCHEMA], "TABLE_MACRO")
      .find((m) => m.name === "bridge_for")!;
    const sig = overload(macro);
    expect(sig.parameters).toEqual([
      "provider",
      "theme",
      "feature_type",
      "release",
    ]);
    // Every partition key is interpolated into the path, which is what bounds
    // the read to one directory instead of the whole release.
    for (const key of ["provider=", "dataset=", "theme=", "type="])
      expect(sig.definition).toContain(key);
    expect(sig.defaultOf("release")).toBe(OVERTURE_RELEASE);
    const desc = overtureCatalog.schemas
      .find((sc) => sc.name === GERS_SCHEMA)!
      .macros!.find((m) => m.name === "bridge_for")!;
    for (const p of desc.parameters)
      expect(desc.parameterDocs?.[p]).toBeTruthy();
  });

  test("changelog_at reaches releases older than the pinned one", async () => {
    const { iface, handle } = await attached();
    const macro = iface
      .schemaContentsMacros(handle, [GERS_SCHEMA], "TABLE_MACRO")
      .find((m) => m.name === "changelog_at")!;
    const sig = overload(macro);
    expect(sig.parameters).toEqual(["release"]);
    expect(sig.definition).toContain("/changelog/");
    expect(sig.definition).toContain("hive_partitioning");
  });
});
