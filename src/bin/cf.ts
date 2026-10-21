// Cloudflare Workers entry point for the Overture Maps VGI worker.
//
// Exposes the same catalog as the stdio (worker.ts) and Bun HTTP (serve.ts)
// entries, in the `export default { fetch }` shape the Workers runtime expects.
// `createVgiFetch` comes from `vgi/worker-cf`, whose workerd export condition
// resolves the flechette Arrow backend at build time — so no arrow-js is
// bundled for the edge.
//
// This worker is a particularly good fit for the edge: it ships only catalog
// metadata (the frozen Overture schemas are imported as a build-time JSON
// constant, so there is no filesystem or S3 access at runtime) and every scan
// executes on the caller's DuckDB.
//
// The Worker is stateless across requests: per-request exchange state
// round-trips through an AEAD-sealed token keyed off VGI_SIGNING_KEY (set as a
// Wrangler secret). A stable key is required — Workers don't preserve in-memory
// state across isolates, so without it a multi-request query (bind → scan)
// would fail when it lands on a different isolate.

import { CompositeCatalogInterface, createVgiFetch, FunctionRegistry } from "vgi/worker-cf";

import { overtureCatalog, OvertureCatalog } from "../catalog.js";
import { OVERTURE_RELEASE } from "../overture.js";

export interface Env {
  /** Stable secret, SHA-256'd to the 32-byte state-token key. Set via
   *  `wrangler secret put VGI_SIGNING_KEY`. */
  VGI_SIGNING_KEY?: string;
  /** State-token TTL in seconds (default 3600). */
  VGI_TOKEN_TTL?: string;
}

async function sha256Key(secret: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return new Uint8Array(digest);
}

// One handler per isolate, cached and rebuilt only if the signing key changes.
let cached: { key: string; handler: (req: Request) => Promise<Response> } | null = null;

async function getHandler(env: Env): Promise<(req: Request) => Promise<Response>> {
  const keyMaterial = env.VGI_SIGNING_KEY ?? "";
  if (cached && cached.key === keyMaterial) return cached.handler;

  const signingKey =
    keyMaterial.length > 0 ? await sha256Key(keyMaterial) : crypto.getRandomValues(new Uint8Array(32));

  const registry = new FunctionRegistry();
  const catalogInterface = new OvertureCatalog(overtureCatalog, registry);
  const composite = new CompositeCatalogInterface([catalogInterface]);

  const handler = createVgiFetch({
    protocol: { registry, catalogInterface: composite },
    signingKey,
    tokenTtl: env.VGI_TOKEN_TTL ? Number(env.VGI_TOKEN_TTL) : 3600,
    // Serve RPC (and GET /health) at the root, matching the Fly/Bun deployment.
    prefix: "",
    serverId: "vgi-overture-maps",
    repositoryUrl: "https://github.com/Query-farm/vgi-overture-maps-typescript",
    // Required since @query-farm/vgi 0.26.0, and worth passing carefully: it
    // drives the standardized landing surface at GET / (catalog tree, Cupola
    // link, ATTACH snippet) plus the browser client at GET /vgi-client.js.
    // Omitting it used to silently downgrade both. `version` carries the served
    // Overture release rather than a package version — that is the number a
    // visitor actually needs, since the catalog is a view onto one snapshot.
    landingInfo: {
      name: "overture",
      doc:
        "Overture Maps open map data — addresses, base layers, buildings, divisions, " +
        "places, transportation — as SQL tables, plus GERS identity and provenance. " +
        "Scans delegate to your own DuckDB's read_parquet; the worker ships only metadata.",
      version: OVERTURE_RELEASE,
    },
  });
  cached = { key: keyMaterial, handler };
  return handler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const handler = await getHandler(env);
    return handler(request);
  },
};
