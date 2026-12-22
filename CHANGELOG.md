# Changelog

All notable changes to `@webergency-utils/server` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.14.0] - 2026-12-22

### Changed
- Upgraded `@webergency-utils/typechecker` dependency to `^0.14.0`.
- Replaced `import * as __tcRuntime` / `const validators = __tcRuntime.validators` AOT emits in `src/compiler/plugin.ts` with direct tree-shakeable named imports via `createRuntimeImportRewriter` / `isCommonJsEmit` from `@webergency-utils/typechecker/transformer` (with CJS-safe namespace + destructuring on CommonJS emits and collision avoidance). Unused validators are now shaken out by bundlers such as esbuild.
- Emitted `.d.cts` declarations natively from `webergency-tsc`'s `dist/**/*.d.ts` output via `scripts/emit-dcts.mjs` (invoked from `tsup.config.ts` `onSuccess` with `dts: false`), eliminating the `tsup --no-dts` workaround on TypeScript 7.1+ so both TS 6 and TS 7.1 CI run plain `npm run build` and verify `NodeNext` CJS/ESM consumer typechecking.

## [0.13.0] - 2026-12-22

### Added
- Native TypeScript **7.1+** support alongside TypeScript **5.x** and **6.x** via `@webergency-utils/typechecker/ts-compat` (`@webergency-utils/typechecker@^0.13.0`).
  - `webergency-tsc`, `@webergency-utils/server/register`, `@webergency-utils/server/transformer`, and `SwaggerSpecGenerator` run natively on TS 5, TS 6, and TS 7.1+ with clean resource disposal (`CompatProgram` / `CompatSession`).
  - `ts-patch` plugin integration remains TS 5/6 only (use `webergency-tsc` or `@webergency-utils/server/register` on TS 7.1+).

### Changed
- Updated `dependencies["@webergency-utils/typechecker"]` to `^0.13.0`.
- Updated `peerDependencies.typescript` to `"^5 || ^6 || ^7.1"` (`7.0.x` is explicitly unsupported).
- Fixed `classImplementsInterface` to handle TS 7.1 `implements` `TypeReferenceNode` entries (`typeName`) as well as TS 5/6 `expression` nodes.
- Fixed `webergency-tsc --noEmit` exit status handling when `emitTransformed({ noEmit: true })` reports `emitSkipped: true` on TS 7.1+.

## [0.12.3] - 2026-12-22

### Changed
- Upgraded `@webergency-utils/typechecker` dependency to `^0.12.2`.
- Removed legacy sidecar manifest and `node_modules` discovery pipeline (`compiler/discovery.ts` / `discoverFromEntryPoint`, `generateManifestCode`, `ProjectRegistry.externalManifests`); extracted `objectToExpression()` into `compiler/object-to-expression.ts`.
- Removed unused internal compiler/runtime code (`MetadataCollector.scanInjections`, `ProjectRegistry['controllers'].injections`, deprecated private `Server.init()`, `isBinaryOrStreamBody`, `SimpleMultibuffer` alias, `decoratorName`, unused imports, and stale `tests/aot/_manifest.js`). No public runtime API changes.

## [0.12.2] - 2026-12-14

### Fixed
- Fixed Dependabot auto-merge workflow (`dependabot-auto-merge.yml`) to match `github_actions` (underscore) and `docker` ecosystems.

### Changed
- Updated `github/codeql-action` (`init`, `analyze`, `upload-sarif`) to `4.39.6` (#94, #95, #97) and ClusterFuzzLite `oss-fuzz-base/base-builder-javascript` base image (#98).

## [0.12.1] - 2026-12-11

### Changed
- Upgraded `@webergency-utils/typechecker` dependency to `^0.12.1`.

### Fixed
- Fixed ClusterFuzzLite PR fuzzing workflow configuration (`cflite_pr.yml`, `.clusterfuzzlite/Dockerfile`, `.clusterfuzzlite/build.sh`) for JavaScript fuzz targets and updated `oss-fuzz-base/base-builder-javascript` (#92).

## [0.12.0] - 2026-12-10

### Added
- **`@webergency-utils/typechecker@0.12.0` support**:
  - Tree-shakeable `/runtime/*` subpath imports across runtime and AOT-emitted code.
  - Native `from: 'headers'` parsing for typed `@Headers` DTOs (with default `'strip'` mode).
  - Async validation (`validateAsync` / `parseAsync`) for DTOs with async custom constraints while keeping synchronous DTOs on the zero-overhead sync path.
  - Re-exported `registerFormat` from `@webergency-utils/server` for custom string format registration.
  - Opt-in `ServerOptions.validationErrorFormat` (`'default' | 'flat' | 'zod' | 'standard'`) backed by `formatValidationErrors`, `toZodIssues`, and `toStandardSchemaIssues`.
  - OpenAPI 3.0 / 3.1 schema target support (`openapi-3.0` / `openapi-3.1`), optional `info` / `servers` / `securitySchemes`, `@Protect` security metadata, and `void` → `204` responses in `SwaggerSpecGenerator`.
- `Server.address()` and `Server.port` public accessors for bound listener inspection (including ephemeral port `0`).
- `TcpMessageAdapter` idle socket timeout and `maxConnections` options.
- `./package.json` subpath export in `package.json`.
- Cross-OS CI smoke tests (`macos-latest`, `windows-latest`), TypeScript 5.x compatibility check, CI lint / typecheck / audit gates, Vitest coverage thresholds, and release tag-vs-`package.json` version verification.
- Expanded Jazzer.js / ClusterFuzzLite fuzzing coverage for `ws-frame`, `multipart` / `multibuffer`, `ndjson-framer`, `http-header-parse`, `client-ip`, `cors`, and `error-response` (`redactSecrets`), plus expanded router and HTTP benchmarks.

### Changed
- Marked `typescript` as an optional peer dependency (`peerDependenciesMeta.typescript.optional = true`) and shipped `.map` files alongside ESM/CJS output to eliminate dangling `sourceMappingURL` warnings.
- Replaced shell-specific `clean` / `reset` scripts with portable Node.js `fs.rmSync` scripts.
- Updated `SECURITY.md` to scope active security support to `0.12.x` and include GitHub Private Vulnerability Reporting.
- Updated `docs/index.html` for v0.12.0 and expanded public API JSDoc documentation across `Server`, decorators, and error classes.

### Fixed
- **Security & DoS hardening**:
  - Guard parameter validation failures are now checked before invoking guards and before running interceptors (including 0-parameter endpoints), and guard `@Body('strip')` no longer overwrites the handler's cached body.
  - Enforced `allowedHosts` and `rateLimit` on 404, 405, and `OPTIONS` responses using a normalized `'*'` key for unmatched routes.
  - Fixed `forward()` so `finalizeResponse` applies the target route's CORS and security configuration instead of the origin route's.
  - Required `Connection: upgrade` and `Sec-WebSocket-Version: 13` on WebSocket upgrades; capped continuation fragment count (`MAX_WS_FRAGMENTS`), stopped frame parsing after a Close frame, and avoided counting interleaved control frames toward fragment payload limits.
  - Hardened multipart parsing: guarded `assignFormValue` against mutating `UploadedFile` instances or colliding scalar/bracket keys, enforced `maxFieldSize` incrementally while streaming, eliminated O(n²) boundary re-scanning, fixed `MultiBuffer.partialIndexOf(buf, offset)`, guarded disk upload writes and `UploadedFile` backpressure/error completion, and cleaned up nested temp files on error.
  - Hardened `cors.ts` (linear wildcard matcher, `allowedHeaders: boolean | Function`, no literal wildcard `Origin` reflection when `Origin` is absent, preflight `Vary` headers, bounded internal caches), `security.ts` (`allowedHosts` with ports, RFC 8941 `Permissions-Policy` `self` token, bounded caches), `rate-limiter.ts` (`parseWindow(0)` / negative window handling), `request-reader.ts` (strict `Content-Length` check and `AbortSignal` stream cancellation), `http-header-parse.ts` (full RFC 9110 header token characters), `match.ts` (capturing-group index alignment), `error-response.ts` (recursive `stack` / `debug` stripping in `clientErrorBody`), and `serializeCookie` (reject/guard invalid `maxAge` and `expires` values).
  - Hardened `NdjsonLineFramer` UTF-8 line-cap pre-checks and cursor-based slicing, and enforced `TcpMessageAdapter` `maxConcurrentPerSocket` across batched NDJSON lines in a single chunk.
- **Lifecycle, reliability & dual-package ESM/CJS safety**:
  - Prevented unhandled Node `res.destroy(err)` crashes on mid-stream and SSE errors; switched SSE streaming to backpressure-aware `pull()`.
  - Rolled back DI singleton/request caches if `onInit()` throws; isolated `onDestroy()` failures in `destroyAll()`; moved controller/interceptor resolution inside request-context cleanup; fixed `ephemeralInstances` and `rpcRequestTemplateCache` memory leaks.
  - Backed `RequestContextStore`, `registryAls`, `directResponseBodies`, and facade `Symbol.hasInstance` with `globalThis[Symbol.for(...)]` for mixed ESM/CJS safety.
  - Hardened `Server.shutdown()` concurrency, `shutdownTimeout: 0`, event-driven request draining, `start()` re-entry, and non-Error throws; wired `this.signal` getter into multipart uploads; aligned `Router.lookup`/`match` `HEAD` fallback and allowed `HEAD /health` & `HEAD /ready`.
  - Flushed RFC 6455 Close frames cleanly, added outbound WebSocket backpressure guard, buffered early WS messages on Bun/Deno, and preserved HTTP status codes on `Microservice` errors.
- **AOT compiler & packaging**:
  - Fixed `@Controller({ path, scope })` AOT metadata emission, bare `@Controller`, route path slash normalization, multiple HTTP method decorators per method, and union return types containing `Response`/`ServerResponse`/`Buffer`.
  - Fixed `@Payload('strip' | 'strict')` mode argument handling, `@Headers`/`@Cookies` default `'strip'` mode, `@Protect` literal/identifier arguments, and `validators` import-binding collision detection.
  - Fixed `@webergency-utils/server/register` to install its loader hook automatically under `node --import` with cached `fs.statSync` checks.
  - Filtered `RPC` and `@Seo` endpoints out of generated OpenAPI paths, excluded `src/compiler/ts.ts` from `tsconfig.build.json` output (eliminating the `@typescript/typescript6` `.d.ts` leak), fixed `coverage:runtime:node` instrumentation scope, and replaced the unsafe `version` script.
- **Documentation & fuzzing**:
  - Fixed `README.md` inaccuracies (`trustProxy: true`, validation mode defaults, `@Response`, `verifyBodyHash`, `ParseError` import origin, `'Internal server error'` casing, `MicroserviceOptions`, `TcpMessageAdapter`).
  - Stopped swallowing unexpected `TypeError`, `RangeError`, and `SyntaxError` exceptions at the top level of `fuzz/server.cjs`.

### Security
- Added `glob`, `minimatch`, and `tar` dependency overrides clearing all high/moderate `npm audit` and Dependabot advisories.
- Hardened GitHub Actions workflows with `persist-credentials: false`, release quality/audit/tag gates, PR ClusterFuzzLite triggering, CodeQL `paths-ignore` fixes, Dependabot Docker tracking for `.clusterfuzzlite/`, and restricted Dependabot auto-merge to `dev-dependencies` and `github-actions`.

## [0.11.1] - 2026-11-11

### Fixed
- Security audit fixes and expanded security test coverage (`security-audit-fixes.test.ts`).

## [0.11.0] - 2026-11-11

### Fixed
- Runtime adapter improvements and multi-host listener / `Host` header port parsing hardening.
- Code review fixes across adapters, security headers, and request processing.
