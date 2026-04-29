# F* MCP Workflow (`fstar-lsp`)

Use the MCP server named `fstar-lsp` for F* (`.fst`, `.fsti`) reasoning before falling back to non-MCP approaches.

## Available MCP tools

- `fstar_verify_file`
- `fstar_verify_definition`
- `fstar_outline_file`
- `fstar_verify_range`
- `fstar_diagnostics`
- `fstar_get_symbol_info`

## Definition-scoped verification (`fstar_verify_definition`)

- Inputs: `file_path`, `line`, optional `character`, optional `timeout_ms`
- Behavior: first lax-checks up to the start of the containing definition, then strictly verifies through the end of that definition.
- Typical use: `Use MCP server fstar-lsp and run fstar_verify_definition on /absolute/path/Module.fst at line N character C.`

## Line-range verification (`fstar_verify_range`)

Use this tool to verify a specific inclusive line range without verifying the full file.

- Inputs: `file_path`, `start_line`, `end_line`, optional `timeout_ms`
- Lines are 1-based and inclusive.
- Behavior: first lax-checks to `start_line`, then strictly verifies through `end_line`.
- Typical use: `Use MCP server fstar-lsp and run fstar_verify_range on /absolute/path/Module.fst from start_line N to end_line M.`

## File outline (`fstar_outline_file`)

Use this tool to request an outline of a file from the LSP API.

- Inputs: `file_path`, optional `timeout_ms`
- Output: `outline` as a single string with one `startLine-endLine: first line` entry per line.
- Typical use: `Use MCP server fstar-lsp and run fstar_outline_file on /absolute/path/Module.fst.`

## Symbol info inside a definition (`fstar_get_symbol_info`)

Use this tool when you know the definition and symbol names but not exact line/column.

- Inputs: `file_path`, `definition_name`, optional `definition_start_line`, `symbol_name`, optional `timeout_ms`
- Behavior: finds the first symbol occurrence inside the selected definition, returns hover info and symbol declaration location.
- Typical use: `Use MCP server fstar-lsp and run fstar_get_symbol_info on /absolute/path/Module.fst for definition_name "let foo" and symbol_name "bar".`

## Conventions

- Prefer absolute file paths when possible.
- Treat line/character inputs as 1-based for MCP verify_definition tools, and line inputs as 1-based for `fstar_verify_range`.
- Report diagnostics with file, line, character, and full message.
- If verification times out, report timeout explicitly and continue with available diagnostics.