# fstar-lsp-mcp

MCP server that exposes F* language-server checks as tools for GitHub Copilot CLI.

It provides:

- `fstar_check_file`
- `fstar_check_definition`
- `fstar_outline_file`
- `fstar_get_definition_body`
- `fstar_verify_range`
- `fstar_diagnostics`
- `fstar_hover`
- `fstar_get_symbol_info`
- `fstar_definition`

## Requirements

- Node.js 18+
- `fstar.exe` available in `PATH`

## Install

From this repository:

```bash
npm install
npm run install:fstar-lsp-mcp
```

The installer script does two things:

1. Extends `~/.copilot/mcp-config.json` with an MCP server named `fstar-lsp`
2. Copies `*.instructions.md` files from `./instructions/` to `~/.copilot/instructions`

After installing, restart Copilot CLI (`/restart`) so config and instructions are reloaded.

## Usage in Copilot CLI

Once installed, the server is available as `fstar-lsp`.

Typical flow:

1. Run `fstar_check_file` on a target `.fst`/`.fsti` file.
2. Use `fstar_outline_file` to retrieve the file outline from the LSP API as compact `start-end: first line` entries.
3. Use `fstar_get_definition_body` to fetch the full body/range of a definition by line or name.
4. If needed, run `fstar_check_definition` on a specific definition.
5. To verify only a specific line window, run `fstar_verify_range` with `start_line` and `end_line`.
6. Use `fstar_get_symbol_info` for symbol lookup inside a specific definition.
7. Use `fstar_diagnostics`, `fstar_hover`, and `fstar_definition` for debugging.

## Run server manually

```bash
node main.js
```

## Maintenance scripts

- `npm test` — run unit tests
- `npm run build:fstar-lsp` — rebuild bundled language server from pinned upstream source
- `npm run verify:fstar-lsp` — verify committed bundle matches pinned upstream source
- `npm run update:fstar-lsp -- --ref <git-ref>` — update pinned upstream ref
- `npm run install:fstar-lsp-mcp` — install/refresh Copilot MCP config and instruction files

## Project layout

- `main.js` — MCP server entrypoint
- `tools.js` — tool registry/specs
- `lib/lsp-server-api.js` — low-level F* LSP API transport/state/cache sync
- `lib/lsp-tooling.js` — MCP tool-level logic built on top of the LSP API
- `scripts/install-fstar-lsp-mcp.js` — installer
- `scripts/sync-fstar-lsp.js` — upstream bundle sync/verify
