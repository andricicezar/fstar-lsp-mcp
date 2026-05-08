# Copilot Instructions

## Build, test, and lint commands

- This repo targets **Node.js 18+**.
- Run the full test suite with `npm test` (`node --test test/fstar_lsp_mcp.test.js test/fstar_lsp_mcp.integration.test.js`).
- Run the unit suite with `npm run test:unit` and the integration suite with `npm run test:integration`.
- Run a single test by name with `node --test --test-name-pattern "<exact test name>" test/fstar_lsp_mcp.test.js test/fstar_lsp_mcp.integration.test.js`.
- The integration tests require `fstar.exe`; they auto-skip when it is unavailable. Use `FSTAR_EXE=/path/to/fstar.exe` to override the binary path.
- There are currently **no build or lint scripts** in `package.json`.

## High-level architecture

- `main.js` is the MCP stdio entrypoint. It creates `FstarToolService`, builds the tool registry from `tools.js`, and serializes all tool results/errors back through the MCP SDK.
- `tools.js` is declarative. Keep tool names, schemas, and argument-to-method wiring there; implement behavior in the service/client layers instead of in the registry.
- `lib/tool-service.js` is the high-level API boundary for MCP tools. It shapes public responses, resolves definitions, orchestrates scoped verification, and routes whole-file verification through `make verify <file>.fst`.
- `lib/fstar-ide-process.js` is the thin raw `fstar.exe --ide` wrapper. Each instance is file-bound and owns only subprocess lifecycle, stdout/stderr parsing, request correlation, and timeouts.
- `lib/fstar-document.js` is the per-file stateful model. Each document owns its file-bound `FstarIdeProcess`, plus disk sync, dependency-aware invalidation, `vfs-add` decisions, scoped verification state, and document-centric lookup helpers.
- `lib/fstar-ide-client.js` is now a thin facade over a 5-entry LRU cache of `FstarDocument` instances, keyed by absolute file path rather than URIs.
- Scoped verification is still intentionally two-phase: lax-check up to the requested start position, then strict-check through the target range. The frame derivation and push/pop stack transitions now live in `FstarDocument`.
- When file text changes on disk, `FstarDocument` keeps the document marked IDE-dirty until the next verification sync and rebuilds verification state from scratch before continuing.
- When an imported dependency changes on disk, `FstarDocument` restarts the file-bound IDE process immediately and clears cached verification state before the next verification continues.
- If a file-bound `fstar.exe --ide` process exits during an operation, `FstarIdeProcess` performs the one-shot retry/restart wrapper and `FstarDocument` resets its per-file runtime state through the restart callback.
- Supporting modules are split by concern: `lib/fstar-document-parser.js` handles F* text parsing/fallback ranges, `lib/core-utils.js` handles shared path/range/diagnostic shaping, `lib/fstar-dependency-scan.js` handles dependency snapshots, and `lib/fstar-config.js` centralizes env parsing.

## Key conventions

- When a task involves `.fst` or `.fsti` files, use the `fstar-lsp` MCP server first and pass **relative paths**.
- Public tool outputs use **1-based** lines/characters even though internal state uses 0-based LSP-style positions.
- Internal document identity and routing use absolute file paths only; do not reintroduce URI-based cache keys or request plumbing.
- Verification and lookup flows in `FstarDocument` are dependency-aware: if an imported module's `.fst`/`.fsti` mtime changes, the document is reloaded before reuse.
- Unit tests live in `test/fstar_lsp_mcp.test.js`, and `fstar.exe`-backed integration tests live in `test/fstar_lsp_mcp.integration.test.js`.
- `fstar_verify_file` shells out from the workspace root with only the file basename, so the consuming F* workspace is expected to provide `make verify`, `make verify <file>.fst`, and `make mcp`.
- The outline fallback intentionally preserves Emacs-style behavior, including comment false positives; the tests lock that in, so do not "clean it up" without updating expectations deliberately.
- When changing API shapes or verification behavior, update both the unit and integration suites together.
