# F* MCP Workflow (`fstar-lsp`)

Use the MCP server named `fstar-lsp` for F* (`.fst`, `.fsti`) reasoning before falling back to non-MCP approaches.

## Available MCP tools

- `fstar_check_file`
- `fstar_check_definition`
- `fstar_diagnostics`
- `fstar_hover`
- `fstar_definition`

## Default workflow

1. Run `fstar_check_file` first on the target file.
2. If errors exist, use `fstar_diagnostics` to collect full diagnostics.
3. For focused proof iteration, use `fstar_check_definition` with a line inside the target definition.
4. Use `fstar_hover` and `fstar_definition` to inspect symbols near failing locations.
5. After edits, rerun `fstar_check_file` or `fstar_check_definition` as appropriate.

## Definition-scoped verification (`fstar_check_definition`)

Use this tool to verify one top-level definition without verifying later definitions in the file.

- Inputs: `file_path`, `line`, optional `character`, optional `timeout_ms`
- Line/character are 1-based.
- Behavior: first lax-checks up to the start of the containing definition, then strictly verifies through the end of that definition.
- Typical use: `Use MCP server fstar-lsp and run fstar_check_definition on /absolute/path/Module.fst at line N character C.`

## Conventions

- Prefer absolute file paths when possible.
- Treat line/character inputs as 1-based for MCP hover/definition/check_definition tools.
- Report diagnostics with file, line, character, and full message.
- If verification times out, report timeout explicitly and continue with available diagnostics.

## F* proof-debug heuristics

- For postcondition failures, add local assertions and call helper lemmas explicitly.
- For unresolved identifiers, check imports and definition order.
- For heavy/slow obligations, split lemmas and narrow proof goals.
