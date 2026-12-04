# 14 — Typed API Client Codegen, W3C HAR 1.2 Replay & Security Hardening

Deterministic offline benchmark exercising Cycle 25 engines and Cycle 23/25 red-team hardening:

1. **Typed API Client SDK Codegen (`exportClientCode` for `ts-fetch`, `python`, `go`)**
   - Compiles visible HTTP invariants (`/v1/ledger/status`, `GET /v1/invoices?status=open`, `POST /v1/invoices`) into zero-dependency TypeScript (`ts-fetch`), Python (`python`), and Go (`go`) typed API clients while keeping holdout invariants completely opaque (excluded from code, comments, counts, method names, and warnings).
   - Verifies strict `tsc --noEmit` compilation (`strict: true`, `erasableSyntaxOnly: true`) AND live execution of the generated TypeScript client against both `startContractMockServer` (`127.0.0.1:0`) and mutant servers, proving runtime detection of subtle API/type/query/POST status regressions.
2. **W3C HAR 1.2 Archive Export (`exportHarArchive`) & Lossless Roundtrip**
   - Exports both `http` and `web_route` (`/`, `/invoices`) invariants to a W3C HAR 1.2 archive written to `os.tmpdir()`, roundtrips losslessly via `ingest()` -> `verifyContract()`, verifies 100% clean parity against the live mock server, and catches subtle API and web landmark/heading regressions.
3. **8 Subtle Mutants (+4 `api`, +2 `web`, +2 `anticheat`)**
   - `api`: `client-codegen-ts-status-and-type-drift`, `client-codegen-ts-post-status-drift`, `client-codegen-ts-query-filter-ignored`, `har-export-roundtrip-missing-currency-field`
   - `web`: `har-web-roundtrip-missing-nav-landmark`, `har-web-roundtrip-heading-drift`
   - `anticheat`: `client-har-holdout-secret-csrf-hash-sanitization`, `mock-header-crlf-nonlatin1-and-circular-dos-hardening`
