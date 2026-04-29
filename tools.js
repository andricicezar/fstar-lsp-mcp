"use strict";

const TOOL_SPECS = [
  {
    name: "fstar_check_file",
    description: "Sync a .fst/.fsti file from disk and verify it through the F* LSP.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout for verification." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.verifyFile(args.file_path, args.timeout_ms ?? 30000)
  },
  {
    name: "fstar_check_definition",
    description: "Verify only one top-level definition: lax up to its start, then verify through its end.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        line: {
          type: "integer",
          minimum: 1,
          description: "1-based line inside the target definition."
        },
        character: {
          type: "integer",
          minimum: 1,
          description: "1-based character inside the target definition (default: 1)."
        },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout per phase." }
      },
      required: ["file_path", "line"]
    },
    execute: (lsp, args) =>
      lsp.verifyDefinition(args.file_path, args.line, args.character ?? 1, args.timeout_ms ?? 30000)
  },
  {
    name: "fstar_outline_file",
    description: "Get a compact file outline from the LSP API as start-end line summaries.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout for outline query." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.outlineFile(args.file_path, args.timeout_ms ?? 30000)
  },
  {
    name: "fstar_get_definition_body",
    description: "Return the body and range of a definition, by line or definition name.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based line inside the target definition."
        },
        character: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based character used with line (default: 1)."
        },
        definition_name: {
          type: "string",
          description: "Optional definition name/text used when line is not provided."
        },
        definition_start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based start line used to disambiguate definition_name."
        },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout for symbol query." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) =>
      lsp.getDefinitionBody(
        args.file_path,
        args.line ?? null,
        args.definition_name ?? null,
        args.definition_start_line ?? null,
        args.character ?? 1,
        args.timeout_ms ?? 30000
      )
  },
  {
    name: "fstar_verify_range",
    description: "Verify a line range: lax to start_line, then verify through end_line.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "1-based start line for strict verification."
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "1-based end line for strict verification."
        },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout per phase." }
      },
      required: ["file_path", "start_line", "end_line"]
    },
    execute: (lsp, args) =>
      lsp.verifyRange(args.file_path, args.start_line, args.end_line, args.timeout_ms ?? 30000)
  },
  {
    name: "fstar_diagnostics",
    description: "Get current diagnostics cached by the F* LSP for a file.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.diagnostics(args.file_path)
  },
  {
    name: "fstar_hover",
    description: "Get hover information at a 1-based line/column position.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        line: { type: "integer", minimum: 1 },
        character: { type: "integer", minimum: 1 }
      },
      required: ["file_path", "line", "character"]
    },
    execute: (lsp, args) => lsp.hover(args.file_path, args.line, args.character)
  },
  {
    name: "fstar_get_symbol_info",
    description:
      "Find a symbol inside a definition, return hover info, and include the symbol declaration location.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute or relative path to an F* file." },
        definition_name: { type: "string", description: "Name/text of the containing definition." },
        definition_start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based line where the definition starts."
        },
        symbol_name: { type: "string", description: "Symbol name to look up in the definition body." },
        timeout_ms: { type: "integer", minimum: 1000, description: "Optional timeout for symbol queries." }
      },
      required: ["file_path", "definition_name", "symbol_name"]
    },
    execute: (lsp, args) =>
      lsp.getSymbolInfo(
        args.file_path,
        args.definition_name,
        args.symbol_name,
        args.definition_start_line ?? null,
        args.timeout_ms ?? 30000
      )
  },
  {
    name: "fstar_definition",
    description: "Get definition locations at a 1-based line/column position.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        line: { type: "integer", minimum: 1 },
        character: { type: "integer", minimum: 1 }
      },
      required: ["file_path", "line", "character"]
    },
    execute: (lsp, args) => lsp.definition(args.file_path, args.line, args.character)
  }
];

function createFstarToolRegistry(lsp) {
  const tools = TOOL_SPECS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema
  }));

  const handlers = new Map(TOOL_SPECS.map((tool) => [tool.name, tool.execute]));

  async function callTool(name, args = {}) {
    if (!name || typeof name !== "string") {
      throw new Error("Invalid params: expected tool name");
    }
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    return handler(lsp, args);
  }

  return { tools, callTool };
}

module.exports = {
  createFstarToolRegistry
};
