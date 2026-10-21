#!/usr/bin/env bun
// Snapshot every Overture theme/type's parquet schema to `overture_schemas.json`.
//
// Run locally via `make freeze-schemas` whenever DEFAULT_OVERTURE_RELEASE bumps
// (or to pin a different release with `RELEASE=<X>`). The worker imports the
// resulting manifest as a build-time constant, so startup does no I/O at all.
//
// Format: one JSON object with the recorded release plus a per-`theme/type`
// entry whose value is a base64-encoded Arrow IPC schema blob. Inspectable in a
// text editor for which-keys-changed git diffs; the binary content keeps the
// serialization canonical so the committed file doesn't drift from Arrow's
// notion of "the schema". This is byte-compatible with the manifest the Python
// worker's `scripts/freeze_schemas.py` produced.
//
// How the schema is obtained: DuckDB reads one parquet file per type and emits
// the result as an Arrow IPC stream (`to_arrow_ipc`, from the community `nanoarrow`
// extension), whose schema message is what we store. Because the file path
// carries `theme=<t>/type=<ty>` segments, DuckDB's Hive-partition detection
// surfaces `theme` and `type` as two trailing VARCHAR columns — exactly the
// shape `read_parquet` produces at scan time on the client, which is what the
// catalog must declare. (Verified field-for-field, including nested structs,
// lists and maps, against the pyarrow-produced manifest this replaces.)
//
// `to_arrow_ipc` emits nothing at all for an empty result, so each probe reads
// `LIMIT 1` rather than `LIMIT 0` — one row out of one file per type.

import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { deserializeSchema, field, schema as arrowSchema, serializeSchema } from "vgi";

import { allDatasets, DEFAULT_OVERTURE_RELEASE } from "../src/overture.js";

const MANIFEST_COMMENT =
  "Frozen Overture parquet schemas — regenerate via `make freeze-schemas` (or " +
  "`bun run scripts/freeze-schemas.ts --release <X>`) whenever you bump " +
  "DEFAULT_OVERTURE_RELEASE in src/overture.ts. The worker imports this file at " +
  "build time so startup needs no S3 round-trips.";

function parseArgs(argv: string[]): { release: string; out: string } {
  let release = process.env.RELEASE || DEFAULT_OVERTURE_RELEASE;
  let out = new URL("../overture_schemas.json", import.meta.url).pathname;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--release") release = argv[++i] ?? release;
    else if (arg.startsWith("--release=")) release = arg.slice("--release=".length);
    else if (arg === "--out") out = argv[++i] ?? out;
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: freeze-schemas.ts [--release <X>] [--out <path>]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { release, out };
}

/**
 * Strip Arrow extension metadata from every top-level field.
 *
 * The manifest stays deliberately untagged — `src/schemas.ts` applies the
 * `geoarrow.wkb` tagging at load time, so changing the tagging never requires a
 * re-freeze. Should a future DuckDB emit geometry pre-tagged, this keeps the
 * committed file canonical either way.
 */
function stripExtensionMetadata(schema: ReturnType<typeof deserializeSchema>) {
  const fields = schema.fields.map((f) => {
    if (!f.metadata?.size) return f;
    const metadata = new Map(f.metadata);
    metadata.delete("ARROW:extension:name");
    metadata.delete("ARROW:extension:metadata");
    return metadata.size === f.metadata.size ? f : field(f.name, f.type, f.nullable, metadata);
  });
  return arrowSchema(fields);
}

/**
 * Read one Overture dataset's Arrow schema through DuckDB.
 *
 * Reads a *single* file out of the dataset's glob. Because every Overture
 * layout embeds its partition keys in the path (`theme=`/`type=` for the themed
 * data, plus `change_type=` for the changelog and `dataset=` for bridge files),
 * DuckDB's Hive detection appends those keys as columns for a single deep file
 * exactly as it does for the whole glob — verified column-for-column against
 * the full-glob DESCRIBE for all three GERS datasets. The flat registry has no
 * partition keys and is unaffected.
 */
async function readSchema(conn: DuckDBConnection, glob: string, release: string): Promise<Uint8Array> {
  const files = await conn.runAndReadAll(`SELECT file FROM glob('${glob}') LIMIT 1`);
  const rows = files.getRows();
  if (rows.length === 0) {
    throw new Error(
      `No parquet file found under ${glob}. Has Overture retired release '${release}'? ` +
        "Pick a currently-published release (Overture retires them after ~60 days).",
    );
  }
  const file = rows[0]![0] as string;

  // to_arrow_ipc yields (ipc BLOB, header BOOLEAN) rows: the header message
  // followed by the batch bodies. Concatenating them (plus the 8-byte
  // end-of-stream marker) forms a complete IPC stream the Arrow reader accepts.
  const result = await conn.runAndReadAll(
    `SELECT ipc FROM to_arrow_ipc((SELECT * FROM read_parquet('${file}') LIMIT 1))`,
  );
  const parts = result.getRows().map((row) => new Uint8Array((row[0] as { bytes: Uint8Array }).bytes));
  if (parts.length === 0) throw new Error(`to_arrow_ipc returned no messages for ${file}`);

  const stream = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + 8);
  let offset = 0;
  for (const part of parts) {
    stream.set(part, offset);
    offset += part.length;
  }

  return serializeSchema(stripExtensionMetadata(deserializeSchema(stream)));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function main(): Promise<number> {
  const { release, out } = parseArgs(process.argv.slice(2));
  const jobs = allDatasets(release);
  console.error(`[freeze] release=${release}, ${jobs.length} datasets -> ${out}`);

  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  await conn.run("INSTALL httpfs; LOAD httpfs; INSTALL nanoarrow FROM community; LOAD nanoarrow; SET s3_region='us-west-2';");

  // Serialize the probes: each is one glob + one single-row parquet read, and a
  // fan-out over the same connection buys little against S3 latency while
  // making a failure harder to attribute.
  const schemas: Record<string, string> = {};
  for (const { key, url } of jobs) {
    const started = Date.now();
    const bytes = await readSchema(conn, url, release);
    schemas[key] = toBase64(bytes);
    console.error(`[freeze]   ${key} (${Date.now() - started} ms)`);
  }

  const manifest = {
    comment: MANIFEST_COMMENT,
    frozen_at: new Date().toISOString(),
    release,
    schemas,
  };
  await Bun.write(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.error(`[freeze] wrote ${Object.keys(schemas).length} schemas to ${out}`);
  return 0;
}

process.exit(await main());
