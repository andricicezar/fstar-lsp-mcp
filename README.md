# fstar-lsp-mcp

MCP server that exposes F* checks and introspection via a direct `fstar.exe --ide` backend for GitHub Copilot CLI.

It provides:

- `fstar_verify_file`
- `fstar_verify_range`
- `fstar_verify_definition`
- `fstar_get_symbol_info`
- `fstar_diagnostics`
- `fstar_outline_file`

Check [tools.js](./tools.js) to see the API.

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

## Integrate MCP into your F\* project

Add this to your `Makefile`, edit the `FSTAR_LSP_MCP_MAIN` variable and point it to where you
installed the MCP server:
```make
FSTAR_LSP_MCP_MAIN ?= $(HOME)/.copilot/fstar-lsp-mcp/main.js
mcp:
    @test -f "$(FSTAR_LSP_MCP_MAIN)" || (echo "Missing MCP server entrypoint: $(FSTAR_LSP_MCP_MAIN)" 1>&2; exit 1)
    @ARGS_FILE="/tmp/fstar-lsp.args"; \
        printf '%s\n' $(FLAGS) > "$$ARGS_FILE"; \
        FSTAR_WORKSPACE_ROOT="$(CURDIR)" FSTAR_LSP_ARGS_FILE="$$ARGS_FILE" exec node "$(FSTAR_LSP_MCP_MAIN)"
```

## Run server manually

```bash
node main.js
```

## Maintenance scripts

- `npm test` — run unit tests
- `npm run install:fstar-lsp-mcp` — install/refresh Copilot MCP config and instruction files

## Project layout

- `main.js` — MCP server entrypoint
- `tools.js` — tool registry/specs
- `lib/tool-service.js` — high-level tool service API
- `lib/fstar-ide-client.js` — low-level `fstar.exe --ide` transport/state/cache sync
- `lib/fstar-config.js` — centralized environment/config parsing
- `lib/fstar-dependency-scan.js` — dependency snapshot caching helpers
- `lib/fstar-document-parser.js` — F* document parsing helpers (outline/definitions/symbol ranges/lookup positions)
- `lib/core-utils.js` — shared range/diagnostic/path helpers
- `scripts/install-fstar-lsp-mcp.js` — installer
