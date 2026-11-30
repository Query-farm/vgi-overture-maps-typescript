SHELL := /bin/bash

.PHONY: install typecheck test test-unit test-stdio test-http test-cloud test-cf \
        worker serve freeze-schemas \
        build smoke-test push deploy \
        cf-dev cf-deploy cf-secret lint

install:
	bun install

typecheck:
	bunx tsc -p tsconfig.json --noEmit

# ---------------------------------------------------------------------------
# Frozen Overture schemas
#
# Snapshot every Overture theme/type's parquet schema to overture_schemas.json.
# Re-run whenever DEFAULT_OVERTURE_RELEASE bumps in src/overture.ts. The worker
# *imports* the manifest, so it becomes a build-time constant — runtime startup
# needs no S3 round-trips and the schemas bundle into the Cloudflare Worker.
# Override the release with: make freeze-schemas RELEASE=2026-04-23.0
# ---------------------------------------------------------------------------
freeze-schemas:
	bun run scripts/freeze-schemas.ts $(if $(RELEASE),--release $(RELEASE))

# ---------------------------------------------------------------------------
# Tests
#
# `make test-unit` is the offline suite (bun test) — catalog shape, tags,
# required filters, scan delegation. Fast, no network.
#
# The .test files in test/sql/ are transport-agnostic: VGI_OVERTURE_WORKER is
# the ATTACH LOCATION — a stdio command, a local HTTP URL, or a deployed URL.
# Run them with DuckDB's unittest runner (a build with the vgi extension).
# They hit real Overture S3 and explicitly LOAD the required extensions so a
# missing extension fails the test instead of silently skipping it. Install
# signed vgi, httpfs, parquet, and json extensions before running the suite.
# ---------------------------------------------------------------------------
VGI_BUILD_DIR ?= $(HOME)/Development/vgi/build/release
TEST_RUNNER   ?= $(VGI_BUILD_DIR)/test/unittest
TEST_PATTERN  ?= test/sql/*
HTTP_PORT     ?= 8000
WORKER_STDIO  ?= bun run $(CURDIR)/src/bin/worker.ts
WORKER_HTTP   ?= http://localhost:$(HTTP_PORT)
FLY_APP       ?= vgi-overture
WORKER_CLOUD  ?= https://$(FLY_APP).fly.dev
WORKER_CF     ?= https://vgi-overture.rusty-bb6.workers.dev
VGI_LINT      ?= uv run --project $(abspath $(CURDIR)/../vgi-lint-check) vgi-lint

test: test-unit test-stdio test-http

test-unit:
	bun test tests/

test-stdio:
	VGI_OVERTURE_WORKER="$(WORKER_STDIO)" $(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"

# Boots a local HTTP server on $(HTTP_PORT), runs the suite against it, stops it.
test-http:
	@if lsof -iTCP:$(HTTP_PORT) -sTCP:LISTEN -t >/dev/null 2>&1; then \
		echo "ERROR: port $(HTTP_PORT) is already in use" >&2; \
		echo "  Kill the existing process: kill $$(lsof -iTCP:$(HTTP_PORT) -sTCP:LISTEN -t)" >&2; \
		exit 1; \
	fi
	@VGI_SIGNING_KEY=dev VGI_HTTP_PORT=$(HTTP_PORT) bun run src/bin/serve.ts & \
		SERVER_PID=$$!; \
		for i in $$(seq 1 20); do curl -fsS http://localhost:$(HTTP_PORT)/health >/dev/null 2>&1 && break; sleep 0.5; done; \
		VGI_OVERTURE_WORKER="$(WORKER_HTTP)" $(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"; \
		TEST_EXIT=$$?; \
		kill $$SERVER_PID 2>/dev/null; wait $$SERVER_PID 2>/dev/null; \
		exit $$TEST_EXIT

test-cloud:
	VGI_OVERTURE_WORKER="$(WORKER_CLOUD)" $(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"

test-cf:
	VGI_OVERTURE_WORKER="$(WORKER_CF)" $(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"

# ---------------------------------------------------------------------------
# Local run
# ---------------------------------------------------------------------------

# stdio, for ATTACH 'overture' (TYPE vgi, LOCATION 'bun run src/bin/worker.ts')
worker:
	bun run src/bin/worker.ts

# HTTP, for ATTACH 'overture' (TYPE vgi, LOCATION 'http://localhost:8000')
serve:
	VGI_SIGNING_KEY=$${VGI_SIGNING_KEY:-dev} bun run src/bin/serve.ts

# Metadata-quality gate — the same linter CI runs, against the live stdio worker.
# GLOBAL lets the linter's parallel cursors inherit the longitude/latitude order.
lint:
	$(VGI_LINT) lint "bun run $(CURDIR)/src/bin/worker.ts" \
		--fail-on info --execute --spatial \
		--setup-sql 'SET GLOBAL geometry_always_xy = true' \
		--agent-tasks-file $(CURDIR)/vgi-agent-tests.yaml

# ---------------------------------------------------------------------------
# Docker / Fly.io deploy
# ---------------------------------------------------------------------------
GIT_COMMIT ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
IMAGE_TAG  := $(GIT_COMMIT)-$(shell date +%Y%m%d%H%M%S)
IMAGE      := registry.fly.io/$(FLY_APP):$(IMAGE_TAG)

build:
	docker build --platform linux/amd64 --build-arg GIT_COMMIT=$(GIT_COMMIT) -t $(IMAGE) .

smoke-test: build
	@echo "Smoke-testing $(IMAGE)..."
	@CID=$$(docker run -d --platform linux/amd64 -e VGI_SIGNING_KEY=dev -p 18000:8000 $(IMAGE)); \
		trap "docker rm -f $$CID >/dev/null" EXIT; \
		for i in $$(seq 1 15); do \
			if curl -fsS -o /dev/null -w "%{http_code}\n" http://localhost:18000/health 2>/dev/null | grep -qE '^(200|401|403|404)$$'; then \
				echo "HTTP server responding"; exit 0; \
			fi; \
			sleep 1; \
		done; \
		echo "ERROR: container did not respond on /health within 15s" >&2; \
		docker logs $$CID >&2; \
		exit 1

push: smoke-test
	fly auth docker
	docker push $(IMAGE)

deploy: push
	fly deploy --image $(IMAGE) --app $(FLY_APP)

# ---------------------------------------------------------------------------
# Cloudflare Workers deploy (src/bin/cf.ts + wrangler.toml). The flechette Arrow
# backend is selected automatically by the workerd export condition, and the
# frozen schemas ride along as a bundled JSON import. Set the state-token key
# once with `make cf-secret` before the first real deploy.
# ---------------------------------------------------------------------------
cf-dev:
	bunx wrangler dev

cf-deploy:
	bunx wrangler deploy

cf-secret:
	@openssl rand -hex 32 | bunx wrangler secret put VGI_SIGNING_KEY
