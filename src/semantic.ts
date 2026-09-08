// Semantic metadata for the Overture Maps catalog.
//
// The model intentionally covers scalar business properties and selected
// nested STRUCT fields. Relationship predicates are typed semantic operations;
// no relationship metadata embeds raw SQL.

import { TypeId, type VgiDataType } from "vgi/worker-cf";

export const SEMANTIC_CATALOG_ID = "farm.query.overture_maps";

type SemanticMember = Record<string, unknown> & {
  member_id: string;
  kind: "identifier" | "dimension" | "measure";
};

type SemanticMemberTemplate = {
  template_id: string;
  template: Record<string, unknown>;
  members: Array<Record<string, unknown> & { member_id: string }>;
};

type SemanticEntry = SemanticMember | SemanticMemberTemplate;

type PhysicalField = { name: string; type: unknown };

type SemanticOptions = {
  entityId?: string;
  sourceArguments?: Array<{
    argument: string;
    parameter: string;
    required?: boolean;
  }>;
};

const HIDDEN_COLUMNS = new Set(["version", "theme", "type"]);
const OMITTED_COLUMNS = new Set(["geometry", "sources"]);

const SPECIAL_MEMBERS: Record<string, SemanticMember> = {
  geometry: {
    member_id: "geometry",
    kind: "dimension",
    column: "geometry",
    data_type: "GEOMETRY",
    hidden: true,
    description: "Feature geometry in OGC:CRS84 longitude/latitude coordinates.",
  },
  connectors: {
    member_id: "connectors",
    kind: "dimension",
    column: "connectors",
    data_type: "STRUCT(connector_id VARCHAR)[]",
    hidden: true,
    description: "Ordered connector references used by the segment.",
  },
  division_ids: {
    member_id: "division_ids",
    kind: "dimension",
    column: "division_ids",
    data_type: "VARCHAR[]",
    hidden: true,
    description: "GERS identifiers of divisions adjoining this boundary.",
  },
};

const COLUMN_ALIASES: Record<string, string> = {
  basic_category: "category",
  type: "feature_type",
};

const CONFORMED_SCALAR_MEMBERS = new Set(["version", "theme", "feature_type"]);

function conformanceId(memberId: string): string {
  return `${SEMANTIC_CATALOG_ID}.common.${memberId}`;
}

const COLUMN_UNITS: Record<string, string> = {
  confidence: "1",
  depth: "m",
  elevation: "m",
  height: "m",
  min_height: "m",
  roof_height: "m",
  roof_direction: "deg",
  level: "1",
  admin_level: "1",
  population: "1",
  num_floors: "1",
  num_floors_underground: "1",
  min_floor: "1",
};

const TYPE_MAP: Record<string, string> = {
  Utf8: "VARCHAR",
  Float64: "DOUBLE",
  Int32: "INTEGER",
  Bool: "BOOLEAN",
};

function physicalTypeName(value: unknown): string | null {
  const textual = TYPE_MAP[String(value)];
  if (textual) return textual;

  const type = value as VgiDataType & {
    bitWidth?: number;
    isSigned?: boolean;
    signed?: boolean;
    precision?: number;
    children?: Array<{ name: string; type: VgiDataType }>;
  };
  if (typeof type?.typeId !== "number") return null;
  switch (type.typeId) {
    case TypeId.Utf8:
    case TypeId.LargeUtf8:
      return "VARCHAR";
    case TypeId.Bool:
      return "BOOLEAN";
    case TypeId.Float:
      return type.precision === 2 ? "DOUBLE" : "REAL";
    case TypeId.Int: {
      const unsigned = (type.isSigned ?? type.signed ?? true) === false;
      const prefix = unsigned ? "U" : "";
      if (type.bitWidth === 8) return `${prefix}TINYINT`;
      if (type.bitWidth === 16) return `${prefix}SMALLINT`;
      if (type.bitWidth === 32) return `${prefix}INTEGER`;
      if (type.bitWidth === 64) return `${prefix}BIGINT`;
      return null;
    }
    case TypeId.Binary:
    case TypeId.LargeBinary:
      return "BLOB";
    case TypeId.List: {
      const child = type.children?.[0];
      const childType = child ? physicalTypeName(child.type) : null;
      return childType ? `${childType}[]` : null;
    }
    case TypeId.Struct: {
      const children = type.children ?? [];
      const fields = children.map((child) => {
        const childType = physicalTypeName(child.type);
        return childType ? `${child.name} ${childType}` : null;
      });
      return fields.length > 0 && fields.every((field) => field !== null)
        ? `STRUCT(${fields.join(", ")})`
        : null;
    }
    default:
      return null;
  }
}

function scalarTypeName(value: unknown): string | null {
  const type = value as VgiDataType;
  if (typeof type?.typeId !== "number") return TYPE_MAP[String(value)] ?? null;
  if (
    type.typeId !== TypeId.Utf8 &&
    type.typeId !== TypeId.LargeUtf8 &&
    type.typeId !== TypeId.Bool &&
    type.typeId !== TypeId.Float &&
    type.typeId !== TypeId.Int
  )
    return null;
  return physicalTypeName(value);
}

const NESTED_MEMBERS: Record<
  string,
  Array<Record<string, unknown> & { member_id: string; kind?: "dimension" }>
> = {
  names: [
    {
      member_id: "name",
      column_path: ["names", "primary"],
      data_type: "VARCHAR",
      description: "Primary display name for the Overture feature.",
    },
  ],
  bbox: [
    {
      member_id: "bbox_xmin",
      conformance_id: conformanceId("bbox_xmin"),
      column_path: ["bbox", "xmin"],
      description:
        "Minimum longitude of the feature bounding box in WGS84 degrees.",
    },
    {
      member_id: "bbox_xmax",
      conformance_id: conformanceId("bbox_xmax"),
      column_path: ["bbox", "xmax"],
      description:
        "Maximum longitude of the feature bounding box in WGS84 degrees.",
    },
    {
      member_id: "bbox_ymin",
      conformance_id: conformanceId("bbox_ymin"),
      column_path: ["bbox", "ymin"],
      description:
        "Minimum latitude of the feature bounding box in WGS84 degrees.",
    },
    {
      member_id: "bbox_ymax",
      conformance_id: conformanceId("bbox_ymax"),
      column_path: ["bbox", "ymax"],
      description:
        "Maximum latitude of the feature bounding box in WGS84 degrees.",
    },
  ],
  cartography: [
    {
      member_id: "prominence",
      column_path: ["cartography", "prominence"],
      data_type: "INTEGER",
      unit: "1",
      description:
        "Overture cartographic prominence used to rank display importance.",
    },
    {
      member_id: "min_zoom",
      column_path: ["cartography", "min_zoom"],
      data_type: "INTEGER",
      unit: "1",
      description: "Minimum suggested map zoom level.",
    },
    {
      member_id: "max_zoom",
      column_path: ["cartography", "max_zoom"],
      data_type: "INTEGER",
      unit: "1",
      description: "Maximum suggested map zoom level.",
    },
    {
      member_id: "sort_key",
      column_path: ["cartography", "sort_key"],
      data_type: "INTEGER",
      unit: "1",
      description: "Overture cartographic ordering key.",
    },
  ],
  norms: [
    {
      member_id: "driving_side",
      column_path: ["norms", "driving_side"],
      data_type: "VARCHAR",
      description: "Locally applicable driving side.",
    },
  ],
  brand: [
    {
      member_id: "brand_wikidata",
      column_path: ["brand", "wikidata"],
      data_type: "VARCHAR",
      description: "Wikidata identifier for the place brand.",
    },
    {
      member_id: "brand_name",
      column_path: ["brand", "names", "primary"],
      data_type: "VARCHAR",
      description: "Primary display name of the place brand.",
    },
  ],
};

const MEASURES: Record<
  string,
  Array<{
    id: string;
    aggregation: "avg" | "max";
    member: string;
    description: string;
  }>
> = {
  "base/bathymetry": [
    {
      id: "average_depth",
      aggregation: "avg",
      member: "depth",
      description: "Average represented underwater depth.",
    },
    {
      id: "maximum_depth",
      aggregation: "max",
      member: "depth",
      description: "Maximum represented underwater depth.",
    },
  ],
  "base/infrastructure": [
    {
      id: "average_height",
      aggregation: "avg",
      member: "height",
      description: "Average infrastructure height.",
    },
    {
      id: "maximum_height",
      aggregation: "max",
      member: "height",
      description: "Maximum infrastructure height.",
    },
  ],
  "base/land": [
    {
      id: "average_elevation",
      aggregation: "avg",
      member: "elevation",
      description: "Average feature elevation.",
    },
    {
      id: "maximum_elevation",
      aggregation: "max",
      member: "elevation",
      description: "Maximum feature elevation.",
    },
  ],
  "base/land_use": [
    {
      id: "average_elevation",
      aggregation: "avg",
      member: "elevation",
      description: "Average land-use feature elevation.",
    },
    {
      id: "maximum_elevation",
      aggregation: "max",
      member: "elevation",
      description: "Maximum land-use feature elevation.",
    },
  ],
  "buildings/building": [
    {
      id: "average_height",
      aggregation: "avg",
      member: "height",
      description: "Average building height.",
    },
    {
      id: "maximum_height",
      aggregation: "max",
      member: "height",
      description: "Maximum building height.",
    },
    {
      id: "average_floors",
      aggregation: "avg",
      member: "num_floors",
      description: "Average reported above-ground floor count.",
    },
  ],
  "buildings/building_part": [
    {
      id: "average_height",
      aggregation: "avg",
      member: "height",
      description: "Average building-part height.",
    },
    {
      id: "maximum_height",
      aggregation: "max",
      member: "height",
      description: "Maximum building-part height.",
    },
  ],
  "divisions/division": [
    {
      id: "maximum_population",
      aggregation: "max",
      member: "population",
      description: "Largest reported population among the selected divisions.",
    },
  ],
  "places/place": [
    {
      id: "average_confidence",
      aggregation: "avg",
      member: "confidence",
      description: "Average Overture existence confidence for selected places.",
    },
  ],
};

const RELATIONSHIPS: Record<string, unknown[]> = {
  "buildings/building_part": [
    {
      relationship_id: "farm.query.overture_maps.building_part_building",
      title: "Building part parent",
      description:
        "Enriches a building part with its parent building when building_id is populated.",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "building_part" },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "building" },
      from_cardinality: { min: 0, max: "many", roles: ["parts"] },
      to_cardinality: { min: 0, max: 1, roles: ["parent_building"] },
      predicate: [
        { from_member: "building_id", to_member: "id", nulls: "not_equal" },
      ],
    },
  ],
  "divisions/division_area": [
    {
      relationship_id: "farm.query.overture_maps.division_area_division",
      title: "Division area identity",
      description:
        "Enriches an administrative area with its corresponding division record.",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "division_area" },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "division" },
      from_cardinality: { min: 0, max: "many", roles: ["areas"] },
      to_cardinality: { min: 0, max: 1, roles: ["division"] },
      predicate: [
        { from_member: "division_id", to_member: "id", nulls: "not_equal" },
      ],
    },
  ],
  "divisions/division_boundary": [
    {
      relationship_id:
        "farm.query.overture_maps.division_boundary_division",
      title: "Boundary divisions",
      description:
        "Relates a division boundary to each adjoining division named in division_ids.",
      from: {
        catalog_id: SEMANTIC_CATALOG_ID,
        entity_id: "division_boundary",
      },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "division" },
      from_cardinality: { min: 0, max: "many", roles: ["boundaries"] },
      to_cardinality: { min: 0, max: "many", roles: ["divisions"] },
      predicate: [
        {
          from_member: "division_ids",
          to_member: "id",
          operator: "list_contains",
          from_element_path: [],
        },
      ],
    },
  ],
  "transportation/segment": [
    {
      relationship_id: "farm.query.overture_maps.segment_connector",
      title: "Segment connectors",
      description:
        "Relates a transportation segment to its repeated connector references.",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "segment" },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "connector" },
      from_cardinality: { min: 0, max: "many", roles: ["segments"] },
      to_cardinality: { min: 0, max: "many", roles: ["connectors"] },
      predicate: [
        {
          from_member: "connectors",
          to_member: "id",
          operator: "list_contains",
          from_element_path: ["connector_id"],
        },
      ],
    },
  ],
  "places/place": [
    {
      relationship_id: "farm.query.overture_maps.place_division_area",
      title: "Containing division areas",
      description:
        "Relates a place geometry to all administrative division areas that contain it.",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "place" },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "division_area" },
      from_cardinality: { min: 0, max: "many", roles: ["places"] },
      to_cardinality: { min: 0, max: "many", roles: ["division_areas"] },
      predicate: [
        {
          from_member: "geometry",
          to_member: "geometry",
          operator: "spatial_within",
        },
      ],
    },
  ],
};

function title(value: string): string {
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function scalarMember(
  field: PhysicalField,
  description?: string,
): SemanticMember | null {
  const type = scalarTypeName(field.type);
  if (!type || OMITTED_COLUMNS.has(field.name) || field.name === "id")
    return null;
  const memberId = COLUMN_ALIASES[field.name] ?? field.name;
  return {
    member_id: memberId,
    kind: "dimension",
    ...(CONFORMED_SCALAR_MEMBERS.has(memberId)
      ? { conformance_id: conformanceId(memberId) }
      : {}),
    column: field.name,
    title: title(memberId),
    data_type: type,
    ...(COLUMN_UNITS[field.name] ? { unit: COLUMN_UNITS[field.name] } : {}),
    ...(HIDDEN_COLUMNS.has(field.name) ? { hidden: true } : {}),
    ...(description ? { description } : {}),
  };
}

export function overtureSemanticTags(
  theme: string,
  featureType: string,
  description: string,
  fields: readonly PhysicalField[],
  comments: Record<string, string>,
  options: SemanticOptions = {},
): Record<string, string> {
  const entityId = options.entityId ?? featureType;
  const members: SemanticEntry[] = [
    {
      member_id: "id",
      kind: "identifier",
      conformance_id: conformanceId("gers_id"),
      column: "id",
      data_type: "VARCHAR",
      title: "GERS ID",
      description:
        comments.id ??
        "Stable Overture Global Entity Reference System identifier.",
    },
  ];

  for (const field of fields) {
    if (SPECIAL_MEMBERS[field.name])
      members.push({ ...SPECIAL_MEMBERS[field.name] });
    const member = scalarMember(field, comments[field.name]);
    if (member) members.push(member);
    const nestedMembers = NESTED_MEMBERS[field.name] ?? [];
    if (field.name === "bbox" && nestedMembers.length) {
      members.push({
        template_id: "bounding_box_dimensions",
        template: {
          kind: "dimension",
          data_type: "DOUBLE",
          unit: "deg",
          hidden: true,
        },
        members: nestedMembers,
      });
    } else {
      for (const nested of nestedMembers) {
        members.push({ ...nested, kind: "dimension" } as SemanticMember);
      }
    }
  }

  const countMemberId = theme === "gers" ? "record_count" : "feature_count";
  members.push({
    member_id: countMemberId,
    kind: "measure",
    aggregation: "count_rows",
    additivity: "additive",
    unit: "1",
    title: theme === "gers" ? "Record Count" : "Feature Count",
    description: `Number of ${featureType.replaceAll("_", " ")} rows in the bounded selection.`,
  });

  if (
    theme === "places" &&
    featureType === "place" &&
    members.some(
      (member) => "member_id" in member && member.member_id === "confidence",
    )
  ) {
    members.push({
      member_id: "high_confidence_feature_count",
      kind: "measure",
      aggregation: "count_rows",
      filter: { member: "confidence", operator: "gte", value: 0.5 },
      additivity: "additive",
      unit: "1",
      title: "High Confidence Feature Count",
      description:
        "Number of place rows with Overture existence confidence greater than or equal to 0.5.",
    });
  }

  if (theme === "gers" && featureType === "changelog") {
    for (const [changeType, titlePrefix] of [
      ["added", "Added"],
      ["removed", "Removed"],
    ] as const) {
      members.push({
        member_id: `${changeType}_record_count`,
        kind: "measure",
        aggregation: "count_rows",
        filter: { member: "change_type", operator: "eq", value: changeType },
        additivity: "additive",
        unit: "1",
        title: `${titlePrefix} Record Count`,
        description: `Number of GERS changelog rows classified as ${changeType}.`,
      });
    }
  }

  for (const measure of MEASURES[`${theme}/${featureType}`] ?? []) {
    if (!members.some((member) => "member_id" in member && member.member_id === measure.member))
      continue;
    members.push({
      member_id: measure.id,
      kind: "measure",
      aggregation: measure.aggregation,
      member: measure.member,
      additivity: "non_additive",
      title: title(measure.id),
      description: measure.description,
    });
  }

  const tags: Record<string, string> = {
    "vgi.semantic_entity": JSON.stringify({
      entity_id: entityId,
      title: title(entityId),
      grain: ["id"],
      description: `${description} One row per stable Overture GERS id.`,
      ...(options.sourceArguments
        ? { source: { arguments: options.sourceArguments } }
        : {}),
    }),
    "vgi.semantic_members": JSON.stringify(members),
  };
  const relationships = [...(RELATIONSHIPS[`${theme}/${featureType}`] ?? [])];
  if (theme !== "gers") {
    relationships.push({
      relationship_id: `${SEMANTIC_CATALOG_ID}.${featureType}_gers_registry`,
      title: `${title(featureType)} GERS lifecycle`,
      description:
        "Relates the feature to its discriminator-qualified GERS registry lifecycle record.",
      from: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: featureType },
      to: { catalog_id: SEMANTIC_CATALOG_ID, entity_id: "registry" },
      from_cardinality: { min: 0, max: 1, roles: ["feature"] },
      to_cardinality: { min: 0, max: 1, roles: ["gers_lifecycle"] },
      predicate: [{ from_member: "id", to_member: "id" }],
      conditions: [
        {
          side: "to",
          member: "path",
          value: `theme=${theme}/type=${featureType}`,
        },
      ],
    });
  }
  if (relationships.length)
    tags["vgi.semantic_relationships"] = JSON.stringify(relationships);
  return tags;
}

function resultType(field: PhysicalField): string | null {
  const type = String(field.type);
  const physical = physicalTypeName(field.type);
  if (physical) return physical;
  if (type === "List<Utf8>") return "VARCHAR[]";
  if (type.startsWith("Struct<{xmin:Float64"))
    return "STRUCT(xmin DOUBLE, xmax DOUBLE, ymin DOUBLE, ymax DOUBLE)";
  return null;
}

export function overtureResultColumns(
  fields: readonly PhysicalField[],
  comments: Record<string, string>,
): string {
  return JSON.stringify(
    fields.map((field) => ({
      name: field.name,
      type: resultType(field) ?? String(field.type),
      description:
        comments[field.name] ?? `Physical ${field.name} field returned by Overture.`,
    })),
  );
}
