import { describe, expect, test } from "bun:test";

import { overtureCatalog } from "../src/catalog.js";
import {
  overtureResultColumns,
  overtureSemanticTags,
  SEMANTIC_CATALOG_ID,
} from "../src/semantic.js";

type Member = {
  member_id: string;
  kind: string;
  column?: string;
  column_path?: string[];
  unit?: string;
  conformance_id?: string;
  filter?: Record<string, unknown>;
  aggregation?: string;
  member?: string;
  additivity?: string;
  hidden?: boolean;
  template_id?: string;
  template?: Record<string, unknown>;
  members?: Member[];
};

const tables = overtureCatalog.schemas.flatMap((schema) =>
  (schema.tables ?? []).map((table) => ({ schema: schema.name!, table })),
);

function members(schema: string, name: string): Member[] {
  const table = tables.find(
    (item) => item.schema === schema && item.table.name === name,
  )!.table;
  return expand(JSON.parse(table.tags!["vgi.semantic_members"]!) as Member[]);
}

function expand(packed: Member[]): Member[] {
  return packed.flatMap((item) =>
    item.template_id
      ? item.members!.map(
          (member) => ({ ...item.template, ...member }) as Member,
        )
      : [item],
  );
}

describe("Overture semantic model", () => {
  test("publishes a stable catalog identity and one entity for every table", () => {
    const identity = JSON.parse(overtureCatalog.tags!["vgi.semantic_catalog"]!);
    expect(identity.catalog_id).toBe(SEMANTIC_CATALOG_ID);
    expect(identity.binding_key).toBe("overture_maps");
    expect(tables).toHaveLength(17);

    for (const { schema, table } of tables) {
      const entity = JSON.parse(table.tags!["vgi.semantic_entity"]!);
      expect(entity.entity_id).toBe(table.name);
      expect(entity.grain).toEqual(["id"]);
      const modeled = members(schema, table.name);
      expect(modeled.find((member) => member.member_id === "id")?.kind).toBe(
        "identifier",
      );
      expect(
        modeled.find((member) => member.member_id === "id")?.conformance_id,
      ).toBe("farm.query.overture_maps.common.gers_id");
      expect(
        modeled.find(
          (member) =>
            member.member_id ===
            (schema === "gers" ? "record_count" : "feature_count"),
        ),
      ).toMatchObject({
        kind: "measure",
        aggregation: "count_rows",
        additivity: "additive",
        unit: "1",
      });
    }
  });

  test("models bounded nested bbox fields with physical units", () => {
    for (const { schema, table } of tables) {
      const modeled = members(schema, table.name);
      for (const axis of ["xmin", "xmax", "ymin", "ymax"]) {
        expect(
          modeled.find((member) => member.member_id === `bbox_${axis}`),
        ).toMatchObject({
          kind: "dimension",
          column_path: ["bbox", axis],
          conformance_id: `farm.query.overture_maps.common.bbox_${axis}`,
          unit: "deg",
          hidden: true,
        });
      }
    }
  });

  test("packs repeated bounding-box dimensions as a member template", () => {
    const table = tables.find((item) => item.table.name === "building")!.table;
    const packed = JSON.parse(table.tags!["vgi.semantic_members"]!) as Member[];
    expect(
      packed.find((member) => member.template_id === "bounding_box_dimensions"),
    ).toMatchObject({
      template: {
        kind: "dimension",
        data_type: "DOUBLE",
        unit: "deg",
        hidden: true,
      },
      members: expect.arrayContaining([
        expect.objectContaining({
          member_id: "bbox_xmin",
          column_path: ["bbox", "xmin"],
        }),
      ]),
    });
  });

  test("normalizes workerd Flechette type objects without String(type)", () => {
    const float64 = { typeId: 3, precision: 2 };
    const fields = [
      { name: "id", type: { typeId: 5 } },
      { name: "confidence", type: float64 },
      {
        name: "bbox",
        type: {
          typeId: 13,
          children: ["xmin", "xmax", "ymin", "ymax"].map((name) => ({
            name,
            type: float64,
          })),
        },
      },
    ];
    const tags = overtureSemanticTags(
      "places",
      "place",
      "Test place.",
      fields,
      {},
    );
    expect(
      expand(JSON.parse(tags["vgi.semantic_members"]) as Member[]).find(
        (member) => member.member_id === "confidence",
      ),
    ).toMatchObject({ kind: "dimension", data_type: "DOUBLE" });
    expect(JSON.parse(overtureResultColumns(fields, {}))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "id", type: "VARCHAR" }),
        expect.objectContaining({ name: "confidence", type: "DOUBLE" }),
        expect.objectContaining({
          name: "bbox",
          type: "STRUCT(xmin DOUBLE, xmax DOUBLE, ymin DOUBLE, ymax DOUBLE)",
        }),
      ]),
    );
  });

  test("uses physical units and conservative aggregate semantics", () => {
    expect(
      members("buildings", "building").find(
        (member) => member.member_id === "height",
      ),
    ).toMatchObject({
      column: "height",
      unit: "m",
    });
    expect(
      members("buildings", "building").find(
        (member) => member.member_id === "average_height",
      ),
    ).toMatchObject({
      aggregation: "avg",
      member: "height",
      additivity: "non_additive",
    });
    expect(
      members("base", "bathymetry").find(
        (member) => member.member_id === "depth",
      ),
    ).toMatchObject({
      unit: "m",
    });
    expect(
      members("places", "place").find(
        (member) => member.member_id === "category",
      ),
    ).toMatchObject({
      column: "basic_category",
    });
    expect(
      members("places", "place").find(
        (member) => member.member_id === "high_confidence_feature_count",
      ),
    ).toMatchObject({
      aggregation: "count_rows",
      filter: { member: "confidence", operator: "gte", value: 0.5 },
      additivity: "additive",
      unit: "1",
    });
  });

  test("publishes typed equality, repeated, spatial, and qualified GERS relationships", () => {
    const part = tables.find(
      (item) => item.table.name === "building_part",
    )!.table;
    const partRelationships = JSON.parse(
      part.tags!["vgi.semantic_relationships"]!,
    );
    expect(partRelationships).toHaveLength(2);
    expect(partRelationships[0]).toMatchObject({
      relationship_id: "farm.query.overture_maps.building_part_building",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "building_part" },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "building" },
      to_cardinality: { min: 0, max: 1 },
    });

    const area = tables.find(
      (item) => item.table.name === "division_area",
    )!.table;
    expect(
      JSON.parse(area.tags!["vgi.semantic_relationships"]!)[0],
    ).toMatchObject({
      relationship_id: "farm.query.overture_maps.division_area_division",
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "division" },
      to_cardinality: { min: 0, max: 1 },
    });

    const segment = tables.find((item) => item.table.name === "segment")!.table;
    const segmentRelationships = JSON.parse(
      segment.tags!["vgi.semantic_relationships"]!,
    );
    expect(segmentRelationships).toContainEqual(
      expect.objectContaining({
        relationship_id: "farm.query.overture_maps.segment_connector",
        predicate: [
          expect.objectContaining({
            operator: "list_contains",
            from_element_path: ["connector_id"],
          }),
        ],
      }),
    );

    const place = tables.find((item) => item.table.name === "place")!.table;
    const placeRelationships = JSON.parse(
      place.tags!["vgi.semantic_relationships"]!,
    );
    expect(placeRelationships).toContainEqual(
      expect.objectContaining({
        relationship_id: "farm.query.overture_maps.place_division_area",
        predicate: [expect.objectContaining({ operator: "spatial_within" })],
        to_cardinality: expect.objectContaining({ max: "many" }),
      }),
    );
    expect(placeRelationships).toContainEqual(
      expect.objectContaining({
        relationship_id: "farm.query.overture_maps.place_gers_registry",
        conditions: [
          expect.objectContaining({
            side: "to",
            member: "path",
            value: "theme=places/type=place",
          }),
        ],
      }),
    );
  });

  test("publishes the fixed-schema changelog macro as a scalar semantic source", () => {
    const macro = overtureCatalog.schemas
      .find((schema) => schema.name === "gers")!
      .macros!.find((candidate) => candidate.name === "changelog_at")!;
    const entity = JSON.parse(macro.tags!["vgi.semantic_entity"]!);
    expect(entity).toMatchObject({
      entity_id: "historical_changelog",
      grain: ["id"],
      source: {
        arguments: [
          { argument: "release", parameter: "release", required: true },
        ],
      },
    });
    expect(JSON.parse(macro.tags!["vgi.result_columns_schema"]!)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "id", type: "VARCHAR" }),
        expect.objectContaining({ name: "bbox", type: expect.stringContaining("STRUCT") }),
      ]),
    );
    const macroMembers = expand(
      JSON.parse(macro.tags!["vgi.semantic_members"]!) as Member[],
    );
    expect(macroMembers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ member_id: "record_count" }),
        expect.objectContaining({
          member_id: "added_record_count",
          filter: { member: "change_type", operator: "eq", value: "added" },
        }),
        expect.objectContaining({
          member_id: "removed_record_count",
          filter: {
            member: "change_type",
            operator: "eq",
            value: "removed",
          },
        }),
      ]),
    );
  });
});
