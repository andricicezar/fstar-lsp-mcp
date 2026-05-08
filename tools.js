"use strict";

function timeoutSecondsToMs(timeoutSeconds, defaultSeconds = 30) {
  const seconds = timeoutSeconds == null ? defaultSeconds : Number(timeoutSeconds);
  if (!Number.isFinite(seconds) || seconds < 1) {
    throw new Error(`Invalid timeout_seconds: expected number >= 1, got ${String(timeoutSeconds)}`);
  }
  return Math.round(seconds * 1000);
}

const TOOL_SPECS = [
  {
    name: "fstar_verify_file",
    description: "Verifies an F* file using the Makefile.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        },
        timeout_seconds: { type: "number", minimum: 1, description: "Optional timeout for verification." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.verifyFile(args.file_path, timeoutSecondsToMs(args.timeout_seconds, 30))
  },
  {
    name: "fstar_verify_definition",
    description: "Verify one top-level definition by name.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        },
        definition_name: {
          type: "string",
          description: "Name/text of the top-level definition to verify."
        },
        timeout_seconds: { type: "number", minimum: 1, description: "Optional timeout per phase." }
      },
      required: ["file_path", "definition_name"]
    },
    execute: (lsp, args) =>
      lsp.verifyDefinition(args.file_path, args.definition_name, timeoutSecondsToMs(args.timeout_seconds, 30))
  },
  {
    name: "fstar_outline_file",
    description: "Get a compact file outline from the LSP API as start-end line summaries.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        },
        timeout_seconds: { type: "number", minimum: 1, description: "Optional timeout for outline query." }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.outlineFile(args.file_path, timeoutSecondsToMs(args.timeout_seconds, 30))
  },
  {
    name: "fstar_verify_range",
    description: "Verify a line range: lax to start_line, then verify through the end of the file.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "1-based start line for strict verification."
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based end line for strict verification; defaults to end of file."
        },
        timeout_seconds: { type: "number", minimum: 1, description: "Optional timeout per phase." }
      },
      required: ["file_path", "start_line"]
    },
    execute: (lsp, args) =>
      lsp.verifyRange(args.file_path, args.start_line, args.end_line, timeoutSecondsToMs(args.timeout_seconds, 30))
  },
  {
    name: "fstar_diagnostics",
    description: "Get current diagnostics cached by the F* LSP for a file.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        }
      },
      required: ["file_path"]
    },
    execute: (lsp, args) => lsp.diagnostics(args.file_path)
  },
  {
    name: "fstar_get_symbol_info",
    description:
      "Find a symbol inside a definition, return hover info, and include the symbol declaration location.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path to an F* file (prefer relative to workspace root; absolute paths are supported)."
        },
        definition_name: { type: "string", description: "Name/text of the containing definition." },
        definition_start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based line where the definition starts."
        },
        symbol_name: { type: "string", description: "Symbol name to look up in the definition body." },
        timeout_seconds: { type: "number", minimum: 1, description: "Optional timeout for symbol queries." }
      },
      required: ["file_path", "definition_name", "symbol_name"]
    },
    execute: (lsp, args) =>
      lsp.getSymbolInfo(
        args.file_path,
        args.definition_name,
        args.symbol_name,
        args.definition_start_line ?? null,
        timeoutSecondsToMs(args.timeout_seconds, 30)
      )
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
