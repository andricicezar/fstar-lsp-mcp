# F* MCP Workflow (`fstar-lsp`)

Use the MCP server named `fstar-lsp` for F* (`.fst`, `.fsti`) reasoning before falling back to non-MCP approaches.

## Available MCP tools

- `fstar_check_file`
- `fstar_check_definition`
- `fstar_list_definitions`
- `fstar_get_definition_body`
- `fstar_verify_range`
- `fstar_diagnostics`
- `fstar_hover`
- `fstar_get_symbol_info`
- `fstar_definition`

## Default workflow

1. Run `fstar_check_file` first on the target file.
2. Use `fstar_list_definitions` to discover definitions and their line ranges.
3. Use `fstar_get_definition_body` when you need the exact body text for a definition.
4. If errors exist, use `fstar_diagnostics` to collect full diagnostics.
5. For focused proof iteration, use `fstar_check_definition` with a line inside the target definition.
6. For focused line-window checks, use `fstar_verify_range` with `start_line` and `end_line`.
7. Use `fstar_get_symbol_info` to inspect a symbol inside a named definition.
8. Use `fstar_hover` and `fstar_definition` for direct position-based inspection.
9. After edits, rerun `fstar_check_file`, `fstar_check_definition`, or `fstar_verify_range` as appropriate.

## Definition-scoped verification (`fstar_check_definition`)

Use this tool to verify one top-level definition without verifying later definitions in the file.

- Inputs: `file_path`, `line`, optional `character`, optional `timeout_ms`
- Line/character are 1-based.
- Behavior: first lax-checks up to the start of the containing definition, then strictly verifies through the end of that definition.
- Typical use: `Use MCP server fstar-lsp and run fstar_check_definition on /absolute/path/Module.fst at line N character C.`

## Line-range verification (`fstar_verify_range`)

Use this tool to verify a specific inclusive line range without verifying the full file.

- Inputs: `file_path`, `start_line`, `end_line`, optional `timeout_ms`
- Lines are 1-based and inclusive.
- Behavior: first lax-checks to `start_line`, then strictly verifies through `end_line`.
- Typical use: `Use MCP server fstar-lsp and run fstar_verify_range on /absolute/path/Module.fst from start_line N to end_line M.`

## List definitions (`fstar_list_definitions`)

Use this tool to list top-level definitions in a file.

- Inputs: `file_path`, optional `timeout_ms`
- Output: definition `name` with `startLine` and `endLine` (and start/end characters).
- Typical use: `Use MCP server fstar-lsp and run fstar_list_definitions on /absolute/path/Module.fst.`

## Get definition body (`fstar_get_definition_body`)

Use this tool to retrieve the exact text body and range of a definition.

- Inputs: `file_path`, and either (`line`, optional `character`) or (`definition_name`, optional `definition_start_line`), plus optional `timeout_ms`
- Output: resolved definition metadata plus `body` text.
- Typical use: `Use MCP server fstar-lsp and run fstar_get_definition_body on /absolute/path/Module.fst with line N.`

## Symbol info inside a definition (`fstar_get_symbol_info`)

Use this tool when you know the definition and symbol names but not exact line/column.

- Inputs: `file_path`, `definition_name`, optional `definition_start_line`, `symbol_name`, optional `timeout_ms`
- Behavior: finds the first symbol occurrence inside the selected definition, returns hover info and symbol declaration location.
- Typical use: `Use MCP server fstar-lsp and run fstar_get_symbol_info on /absolute/path/Module.fst for definition_name "let foo" and symbol_name "bar".`

## Conventions

- Prefer absolute file paths when possible.
- Treat line/character inputs as 1-based for MCP hover/definition/check_definition tools, and line inputs as 1-based for `fstar_verify_range`.
- Report diagnostics with file, line, character, and full message.
- If verification times out, report timeout explicitly and continue with available diagnostics.

## F* proof-debug heuristics

- For postcondition failures, add local assertions and call helper lemmas explicitly.
- For unresolved identifiers, check imports and definition order.
- For heavy/slow obligations, split lemmas and narrow proof goals.
