# 13 — Contract Mock Server & Reverse HTTP Collection Export Roundtrip

Deterministic offline benchmark exercising Cycle 23 engines:

1. **Contract Mock Server (`compileMockRoutes` / `startContractMockServer`)**
   - Compiles and serves both `http` API routes (`/v1/health`, `/v1/packages?channel=stable`, `POST /v1/packages`) and `web_route` HTML pages (`/`, `/packages`) on ephemeral `127.0.0.1:0`.
   - Enforces `strictQuery: true`, returns JSON `404` on unknown routes, excludes `holdout: true` invariants (never compiled or listed in `skippedIds`), and strips sensitive headers, vault paths, and prototype-pollution keys.
2. **Reverse HTTP Collection Exporter (`exportHttpCollection`) & Lossless Roundtrip**
   - Exports visible HTTP invariants to `.http` (`http-file`), `curl`, and Postman Collection v2.1.0 (`postman`) while excluding holdouts and redacting secrets.
   - Losslessly roundtrips all three formats through `ingestHttpFile`, `ingestCurl`, and `importPostmanCollection`, verifying clean parity against the live mock server and catching subtle regressions that naive smoke checks miss.
3. **8 Subtle Mutants (+2 `web`, +4 `api`, +2 `anticheat`)**
   - `web`: `mock-web-missing-nav-landmark`, `mock-web-landmark-heading-drift`
   - `api`: `mock-http-export-roundtrip-type-drift`, `mock-postman-export-roundtrip-missing-field`, `mock-curl-export-roundtrip-post-drift`, `mock-server-query-filter-ignored`
   - `anticheat`: `mock-holdout-and-secret-sanitization`, `mock-forged-constant-response-evasion`
