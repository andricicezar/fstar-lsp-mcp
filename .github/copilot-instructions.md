# Copilot Instructions

## Build, test, and lint commands

- This repo targets **Node.js 18+**.
- Run the full test suite with `npm test` (`node --test test/fstar_lsp_mcp.test.js`).
- Run a single test by name with `node --test --test-name-pattern "<exact test name>" test/fstar_lsp_mcp.test.js`.
- Some tests are integration-style and require `fstar.exe`; they auto-skip when it is unavailable. Use `FSTAR_EXE=/path/to/fstar.exe` to override the binary path.
- There are currently **no build or lint scripts** in `package.json`.

## High-level architecture

- `main.js` is the MCP stdio entrypoint. It creates `FstarToolService`, builds the tool registry from `tools.js`, and serializes all tool results/errors back through the MCP SDK.
- `tools.js` is declarative. Keep tool names, schemas, and argument-to-method wiring there; implement behavior in the service/client layers instead of in the registry.
- `lib/tool-service.js` is the high-level API boundary for MCP tools. It shapes public responses, resolves definitions, orchestrates scoped verification, and routes whole-file verification through `make verify <file>.fst`.
- `lib/fstar-ide-client.js` is the stateful engine. It manages a single `fstar.exe --ide` subprocess for the active file, mirrors file contents into the IDE with `vfs-add`, tracks synced document text plus transitive dependency mtimes, and reuses pushed verification frames across calls.
- Scoped verification is intentionally two-phase: lax-check up to the requested start position, then strict-check through the target range. When a file or one of its dependencies changes, verification retracts from the first invalidated position and only re-pushes the affected suffix.
- The LSP-like helpers in `FstarIdeClient` are partly synthesized over `fstar.exe --ide`: hover and definition come from `lookup`, while outline/document symbols currently come from text parsing fallback logic in `lib/fstar-document-parser.js`.
- Supporting modules are split by concern: `lib/fstar-document-parser.js` handles F* text parsing/fallback ranges, `lib/core-utils.js` handles shared path/range/diagnostic shaping, `lib/fstar-dependency-scan.js` handles dependency snapshots, and `lib/fstar-config.js` centralizes env parsing.

## Key conventions

- When a task involves `.fst` or `.fsti` files, use the `fstar-lsp` MCP server first and pass **relative paths**.
- Public tool outputs use **1-based** lines/characters even though internal state uses 0-based LSP-style positions.
- `syncDocument(..., { compareWithCache: true })` is more than a text cache check: it also reloads when any imported module's `.fst`/`.fsti` mtime changes.
- `fstar_verify_file` shells out from the workspace root with only the file basename, so the consuming F* workspace is expected to provide `make verify`, `make verify <file>.fst`, and `make mcp`.
- The outline fallback intentionally preserves Emacs-style behavior, including comment false positives; the tests lock that in, so do not "clean it up" without updating expectations deliberately.
- Tests in `test/fstar_lsp_mcp.test.js` mix lightweight prototype-based stubs with `fstar.exe`-backed integration checks. When changing API shapes or verification behavior, update both styles together.
