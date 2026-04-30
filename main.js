"use strict";

const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");

const { FstarToolService } = require("./lib/tool-service.js");
const { createFstarToolRegistry } = require("./tools.js");
const {
  comparePosition,
  rangeContainsPosition,
  rangesOverlap,
  filterDiagnosticsByRange,
  statusKindsForRange,
  fallbackTopLevelDefinitionRange
} = require("./lib/core-utils.js");

class FstarMcpServer {
  constructor() {
    this.toolService = new FstarToolService();
    this.lsp = this.toolService;
    this.toolRegistry = createFstarToolRegistry(this.toolService);
    this.tools = this.toolRegistry.tools;

    this.server = new Server(
      { name: "fstar-lsp-mcp", version: "0.1.0" },
      { capabilities: { tools: {} } }
    );
    this.transport = null;

    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.tools }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params?.name;
      const args = request.params?.arguments || {};
      try {
        const result = await this.callTool(name, args);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true
        };
      }
    });
  }

  ensureToolRegistry() {
    if (!this.toolService) {
      this.toolService = this.lsp || new FstarToolService();
    }
    if (!this.lsp) {
      this.lsp = this.toolService;
    }
    if (!this.toolRegistry) {
      this.toolRegistry = createFstarToolRegistry(this.toolService);
      this.tools = this.toolRegistry.tools;
    }
    return this.toolRegistry;
  }

  async start() {
    if (this.transport) return;
    this.transport = new StdioServerTransport();
    await this.server.connect(this.transport);
  }

  async callTool(name, args) {
    return this.ensureToolRegistry().callTool(name, args);
  }
}

async function main() {
  const server = new FstarMcpServer();
  await server.start();
}

module.exports = {
  FstarToolService,
  FstarLspClient: FstarToolService,
  FstarMcpServer,
  __test: {
    comparePosition,
    rangeContainsPosition,
    rangesOverlap,
    filterDiagnosticsByRange,
    statusKindsForRange,
    fallbackTopLevelDefinitionRange
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error("Failed to start fstar-lsp-mcp:", String(err));
    process.exit(1);
  });
}
