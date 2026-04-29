# F* MCP Prompt Patterns

Use these prompt templates when working on F* with MCP (`fstar-lsp`).

## Verify a file

`Use MCP server fstar-lsp and run fstar_check_file on /absolute/path/Module.fst. Report all errors with line and message.`

## Verify one definition

`Use MCP server fstar-lsp and run fstar_check_definition on /absolute/path/Module.fst at line N character C. Report the definition range and diagnostics.`

## List definitions in a file

`Use MCP server fstar-lsp and run fstar_list_definitions on /absolute/path/Module.fst. Return each definition name with its startLine and endLine.`

## Get one definition body

`Use MCP server fstar-lsp and run fstar_get_definition_body on /absolute/path/Module.fst with line N. Return definition range and full body text.`

## Get symbol info in a definition

`Use MCP server fstar-lsp and run fstar_get_symbol_info on /absolute/path/Module.fst with definition_name "let foo", symbol_name "bar", and optionally definition_start_line N. Return hover info and symbolDefinition location.`

## Verify a line range

`Use MCP server fstar-lsp and run fstar_verify_range on /absolute/path/Module.fst with start_line N and end_line M. Report range diagnostics and timeout status.`

## Diagnose one failing location

`Use MCP server fstar-lsp. First run fstar_diagnostics on /absolute/path/Module.fst, then explain the error around line N and suggest the smallest fix.`

## Symbol understanding at a location

`Use MCP server fstar-lsp and call fstar_hover for /absolute/path/Module.fst at line N character C. Explain the type/info in plain language.`

## Navigate to declaration

`Use MCP server fstar-lsp and call fstar_definition for /absolute/path/Module.fst at line N character C. Show the declaration location and why it matters.`

## Edit-then-recheck loop

`Fix the failing proof in /absolute/path/Module.fst. Use fstar_check_file after each change and stop when there are zero errors.`

## Compare before/after errors

`Run fstar_check_file on /absolute/path/Module.fst, apply a minimal fix for the top error, then run fstar_check_file again and summarize what changed.`

## Timeout-aware check

`Use MCP server fstar-lsp to verify /absolute/path/Module.fst. If verification times out, still return current diagnostics and identify the first blocking error.`
