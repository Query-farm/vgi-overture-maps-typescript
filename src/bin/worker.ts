// Entry point for the Overture Maps VGI worker (stdio + AF_UNIX launcher transports).
//
// DuckDB spawns this as a subprocess for stdio mode:
//   ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts');
//
// The catalog is metadata-only — no table functions to register — so the
// FunctionRegistry stays empty; every scan delegates to the client's
// read_parquet via OvertureCatalog.tableScanFunctionGet.

import { FunctionRegistry, Worker } from "vgi";

import { overtureCatalog, OvertureCatalog } from "../catalog.js";

const registry = new FunctionRegistry();

const worker = new Worker({
  catalog: overtureCatalog,
  catalogInterfaceFactory: () => new OvertureCatalog(overtureCatalog, registry),
});
worker.run();
