const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const JSONRPC_VERSION = "2.0";
const VERIFY_SETTLE_MS = Number(process.env.FSTAR_LSP_VERIFY_SETTLE_MS || 150);

function readJsonRpcFromStdio(stream, onMessage, options = {}) {
  const allowNdjson = Boolean(options.allowNdjson);
  let buffer = Buffer.alloc(0);

  stream.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const prefix = buffer.slice(0, 32).toString("ascii");
      const looksLikeHeader = /^Content-Length:/i.test(prefix);
      const crlfSep = buffer.indexOf("\r\n\r\n");
      const lfSep = buffer.indexOf("\n\n");
      let sep = -1;
      let sepLen = 0;
      if (crlfSep >= 0 && (lfSep < 0 || crlfSep <= lfSep)) {
        sep = crlfSep;
        sepLen = 4;
      } else if (lfSep >= 0) {
        sep = lfSep;
        sepLen = 2;
      }

      if (looksLikeHeader) {
        if (sep < 0) break;
        const header = buffer.slice(0, sep).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
          buffer = buffer.slice(sep + sepLen);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sep + sepLen;
        if (buffer.length < bodyStart + len) break;
        const body = buffer.slice(bodyStart, bodyStart + len).toString("utf8");
        buffer = buffer.slice(bodyStart + len);
        try {
          onMessage(JSON.parse(body), "content-length");
        } catch (err) {
          console.error("Failed to parse JSON-RPC message:", String(err));
        }
        continue;
      }

      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).toString("utf8").trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;

      if (!allowNdjson) {
        continue;
      }

      try {
        onMessage(JSON.parse(line), "ndjson");
      } catch (err) {
        console.error("Failed to parse newline JSON-RPC message:", String(err));
      }
    }
  });
}

function writeJsonRpcToStdio(stream, message, mode = "content-length") {
  const bodyText = JSON.stringify(message);
  if (mode === "ndjson") {
    stream.write(`${bodyText}\n`);
    return;
  }
  const body = Buffer.from(bodyText, "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  stream.write(header);
  stream.write(body);
}

function toAbsPath(filePath) {
  return path.resolve(filePath);
}

function toFileUri(absPath) {
  return pathToFileURL(absPath).toString();
}

function formatDiagnostics(diags) {
  return (diags || []).map((d) => ({
    severity: d.severity,
    line: (d.range?.start?.line ?? -1) + 1,
    character: (d.range?.start?.character ?? -1) + 1,
    endLine: (d.range?.end?.line ?? -1) + 1,
    endCharacter: (d.range?.end?.character ?? -1) + 1,
    message: d.message
  }));
}

function comparePosition(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

function rangesOverlap(a, b) {
  return comparePosition(a.start, b.end) <= 0 && comparePosition(b.start, a.end) <= 0;
}

function filterDiagnosticsByRange(diags, range) {
  return (diags || []).filter((d) => {
    const dr = d?.range;
    if (!dr?.start || !dr?.end) return true;
    return rangesOverlap(dr, range);
  });
}

function statusKindsForRange(fragments, range, fallbackKinds = []) {
  const kinds = (fragments || [])
    .filter((f) => f?.range?.start && f?.range?.end && rangesOverlap(f.range, range))
    .map((f) => f.kind);
  return [...new Set(kinds.length > 0 ? kinds : fallbackKinds)];
}

function rangeContainsPosition(range, position) {
  return comparePosition(range.start, position) <= 0 && comparePosition(position, range.end) <= 0;
}

function rangeSpan(range) {
  const lineSpan = Math.max(0, range.end.line - range.start.line);
  const charSpan = Math.max(0, range.end.character - range.start.character);
  return lineSpan * 1000000 + charSpan;
}

function previousPosition(position, lines) {
  if (position.character > 0) {
    return { line: position.line, character: position.character - 1 };
  }
  if (position.line > 0) {
    const prevLine = lines[position.line - 1] || "";
    return { line: position.line - 1, character: prevLine.length };
  }
  return null;
}

function symbolRange(symbol) {
  return symbol?.range || symbol?.location?.range || null;
}

function flattenDocumentSymbols(symbols, depth = 0, out = []) {
  for (const symbol of symbols || []) {
    const range = symbolRange(symbol);
    if (!range) continue;
    out.push({ symbol, range, depth });
    if (Array.isArray(symbol.children) && symbol.children.length > 0) {
      flattenDocumentSymbols(symbol.children, depth + 1, out);
    }
  }
  return out;
}

function pickTopLevelSymbolAtPosition(symbols, position) {
  const flat = flattenDocumentSymbols(symbols);
  const containing = flat.filter((entry) => rangeContainsPosition(entry.range, position));
  if (containing.length === 0) return null;
  containing.sort((a, b) => a.depth - b.depth || rangeSpan(a.range) - rangeSpan(b.range));
  return containing[0];
}

function fallbackTopLevelDefinitionRange(lines, position) {
  const startRe = /^(let|type|val|assume|effect|new_effect|sub_effect|exception)\b/;
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] || "").trimStart();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("(*")) continue;
    if (startRe.test(trimmed)) starts.push(i);
  }
  if (starts.length === 0) return null;

  let startLine = starts[0];
  for (const candidate of starts) {
    if (candidate > position.line) break;
    startLine = candidate;
  }
  const nextStart = starts.find((candidate) => candidate > startLine);
  const endLine = nextStart === undefined ? lines.length - 1 : Math.max(startLine, nextStart - 1);
  const endCharacter = (lines[endLine] || "").length;
  return {
    name: (lines[startLine] || "").trim(),
    kind: null,
    range: {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: endCharacter }
    },
    source: "fallback"
  };
}

function resolveWaiter(state, waiter) {
  if (state.waiter !== waiter) return;
  state.waiter = null;
  if (waiter.timer) clearTimeout(waiter.timer);
  if (waiter.quietTimer) clearTimeout(waiter.quietTimer);
  waiter.resolve();
}

function scheduleWaiterResolve(state, waiter, delayMs) {
  if (waiter.quietTimer) clearTimeout(waiter.quietTimer);
  waiter.quietTimer = setTimeout(() => resolveWaiter(state, waiter), delayMs);
}

class FstarLspClient {
  constructor() {
    const driverPath =
      process.env.FSTAR_LSP_DRIVER_PATH || path.join(__dirname, "fstar_lsp_driver.js");
    this.workspaceRoot = path.resolve(process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.driverPath = driverPath;
    this.proc = spawn(process.execPath, [this.driverPath], {
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.nextId = 1;
    this.pending = new Map();
    this.docs = new Map(); // uri -> { version, diagnostics, statusKinds, waiter }
    this.fileTextCache = new Map(); // absPath -> last synced text
    this.initPromise = null;

    readJsonRpcFromStdio(this.proc.stdout, (msg) => this.onMessage(msg));

    this.proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[fstar-lsp] ${text}`);
    });

    this.proc.on("exit", (code, signal) => {
      const reason = `F* LSP exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      for (const { reject, timer } of this.pending.values()) {
        if (timer) clearTimeout(timer);
        reject(new Error(reason));
      }
      this.pending.clear();
    });
  }

  ensureDocState(uri) {
    if (!this.docs.has(uri)) {
        this.docs.set(uri, {
          version: 0,
          diagnostics: [],
          statusKinds: [],
          statusFragments: [],
          diagVersion: 0,
          waiter: null
        });
    }
    return this.docs.get(uri);
  }

  onMessage(msg) {
    if (msg.method === "workspace/configuration" && Object.prototype.hasOwnProperty.call(msg, "id")) {
      this.send({
        jsonrpc: JSONRPC_VERSION,
        id: msg.id,
        result: [
          {
            verifyOnOpen: true,
            verifyOnSave: false,
            flyCheck: true,
            debug: false,
            fstar_exe: "fstar.exe",
            customFStarArgs: []
          }
        ]
      });
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, "id")) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message || "LSP request failed"));
      else pending.resolve(msg.result);
      return;
    }

    if (msg.method === "textDocument/publishDiagnostics") {
      const uri = msg.params?.uri;
      if (!uri) return;
      const state = this.ensureDocState(uri);
      state.diagnostics = msg.params?.diagnostics || [];
      state.diagVersion += 1;

      const waiter = state.waiter;
      if (waiter) {
        if (waiter.terminalSeen && state.diagVersion > waiter.startDiagVersion) {
          scheduleWaiterResolve(state, waiter, waiter.settleMs);
        } else if (
          state.diagVersion > waiter.startDiagVersion &&
          state.diagnostics.length > 0 &&
          !waiter.sawProgress
        ) {
          scheduleWaiterResolve(state, waiter, 800);
        }
      }
      return;
    }

    if (msg.method === "$/fstar/status") {
      const uri = msg.params?.uri;
      if (!uri) return;
      const state = this.ensureDocState(uri);
      state.statusFragments = msg.params?.fragments || [];
      state.statusKinds = state.statusFragments.map((f) => f.kind);

      const waiter = state.waiter;
      if (!waiter) return;

      const hasProgress = state.statusKinds.includes("started") || state.statusKinds.includes("in-progress");
      if (hasProgress) waiter.sawProgress = true;
      const hasTerminal = state.statusKinds.some((k) => k === "ok" || k === "failed");
      const terminal = state.statusKinds.length > 0 && !hasProgress && (hasTerminal || waiter.sawProgress);

      if (terminal) {
        waiter.terminalSeen = true;
        scheduleWaiterResolve(state, waiter, waiter.settleMs);
      }
    }
  }

  send(message) {
    writeJsonRpcToStdio(this.proc.stdin, message);
  }

  request(method, params, timeoutMs = 20000) {
    const id = this.nextId++;
    this.send({ jsonrpc: JSONRPC_VERSION, id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request timed out for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: JSONRPC_VERSION, method, params });
  }

  async ensureInitialized() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await this.request("initialize", {
        processId: process.pid,
        rootUri: toFileUri(this.workspaceRoot),
        workspaceFolders: [{ uri: toFileUri(this.workspaceRoot), name: path.basename(this.workspaceRoot) }],
        capabilities: {}
      });
      this.notify("initialized", {});
    })();
    return this.initPromise;
  }

  ensureFileOnDisk(absPath) {
    if (!fs.existsSync(absPath)) throw new Error(`File not found: ${absPath}`);
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) throw new Error(`Not a file: ${absPath}`);
  }

  syncDocument(filePath, options = {}) {
    const compareWithCache = Boolean(options.compareWithCache);
    const absPath = toAbsPath(filePath);
    this.ensureFileOnDisk(absPath);
    const text = fs.readFileSync(absPath, "utf8");
    const uri = toFileUri(absPath);
    const state = this.ensureDocState(uri);
    const cachedText = compareWithCache ? this.fileTextCache.get(absPath) : undefined;
    const hadCachedText = compareWithCache && cachedText !== undefined;
    const textChanged = compareWithCache ? cachedText !== text : true;
    let lspUpdated = false;

    if (state.version === 0) {
      state.version = 1;
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: "fstar",
          version: state.version,
          text
        }
      });
      lspUpdated = true;
    } else if (!compareWithCache || textChanged) {
      state.version += 1;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: state.version },
        contentChanges: [{ text }]
      });
      lspUpdated = true;
    }
    if (compareWithCache) {
      this.fileTextCache.set(absPath, text);
    }
    return {
      absPath,
      uri,
      text,
      state,
      cache: compareWithCache
        ? {
            hadCachedText,
            textChanged,
            lspUpdated
          }
        : null
    };
  }

  async verifyToPosition(uri, state, position, lax, timeoutMs) {
    if (state.waiter) {
      if (state.waiter.timer) clearTimeout(state.waiter.timer);
      if (state.waiter.quietTimer) clearTimeout(state.waiter.quietTimer);
      state.waiter.resolve();
      state.waiter = null;
    }

    state.statusKinds = [];
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (state.waiter?.quietTimer) clearTimeout(state.waiter.quietTimer);
        state.waiter = null;
        resolve("timeout");
      }, timeoutMs);
      state.waiter = {
        resolve,
        timer,
        quietTimer: null,
        sawProgress: false,
        terminalSeen: false,
        settleMs: VERIFY_SETTLE_MS,
        startDiagVersion: state.diagVersion
      };
      this.notify("$/fstar/verifyToPosition", { uri, position, lax });
    });
  }

  async resolveDefinitionAtPosition(uri, text, lineZeroBased, characterZeroBased) {
    const position = {
      line: Math.max(0, lineZeroBased),
      character: Math.max(0, characterZeroBased)
    };

    try {
      const symbols = await this.request("textDocument/documentSymbol", { textDocument: { uri } });
      const target = pickTopLevelSymbolAtPosition(Array.isArray(symbols) ? symbols : [], position);
      if (target) {
        return {
          name: target.symbol?.name || "(anonymous)",
          kind: target.symbol?.kind ?? null,
          range: target.range,
          source: "documentSymbol"
        };
      }
    } catch (_err) {
      // Fallback to text-based extraction when documentSymbol is unavailable.
    }

    const lines = text.split(/\r?\n/);
    const fallback = fallbackTopLevelDefinitionRange(lines, position);
    if (fallback) return fallback;
    throw new Error(
      `Could not locate a top-level definition at line ${position.line + 1}, character ${position.character + 1}`
    );
  }

  async verifyFile(filePath, timeoutMs = 30000) {
    const startedAt = Date.now();
    await this.ensureInitialized();
    const { absPath, uri, text, state } = this.syncDocument(filePath);
    const lines = text.split(/\r?\n/);
    const lastLine = Math.max(0, lines.length - 1);
    const lastChar = (lines[lastLine] || "").length;

    const verifyState = await this.verifyToPosition(
      uri,
      state,
      { line: lastLine, character: lastChar },
      false,
      timeoutMs
    );

    const verificationMs = Date.now() - startedAt;

    return {
      file: absPath,
      errors: state.diagnostics.filter((d) => d.severity === 1).length,
      warnings: state.diagnostics.filter((d) => d.severity === 2).length,
      status: [...new Set(state.statusKinds)],
      timedOut: verifyState === "timeout",
      verificationMs,
      verificationSeconds: Number((verificationMs / 1000).toFixed(3)),
      diagnostics: formatDiagnostics(state.diagnostics)
    };
  }

  async verifyDefinition(filePath, line, character = 1, timeoutMs = 30000) {
    const startedAt = Date.now();
    await this.ensureInitialized();
    const { absPath, uri, text, state, cache } = this.syncDocument(filePath, { compareWithCache: true });
    if (cache?.lspUpdated) {
      try {
        await this.request("textDocument/documentSymbol", { textDocument: { uri } }, Math.min(timeoutMs, 20000));
      } catch (_err) {
        // Best-effort sync barrier; verifyDefinition still resolves the target range below.
      }
    }
    const lines = text.split(/\r?\n/);
    const definition = await this.resolveDefinitionAtPosition(uri, text, line - 1, character - 1);

    const prefixPosition = definition.range.start;
    let laxPrefixTimedOut = false;
    if (prefixPosition) {
      const prefixState = await this.verifyToPosition(uri, state, prefixPosition, true, timeoutMs);
      laxPrefixTimedOut = prefixState === "timeout";
    }

    const verifyState = await this.verifyToPosition(uri, state, definition.range.end, false, timeoutMs);
    const verificationMs = Date.now() - startedAt;
    const scopedDiagnostics = filterDiagnosticsByRange(state.diagnostics, definition.range);
    const scopedStatusKinds = statusKindsForRange(state.statusFragments, definition.range, state.statusKinds);

    return {
      file: absPath,
      definition: {
        name: definition.name,
        kind: definition.kind,
        resolver: definition.source,
        startLine: definition.range.start.line + 1,
        startCharacter: definition.range.start.character + 1,
        endLine: definition.range.end.line + 1,
        endCharacter: definition.range.end.character + 1
      },
      errors: scopedDiagnostics.filter((d) => d.severity === 1).length,
      warnings: scopedDiagnostics.filter((d) => d.severity === 2).length,
      status: scopedStatusKinds,
      timedOut: verifyState === "timeout",
      laxPrefixTimedOut,
      verificationMs,
      verificationSeconds: Number((verificationMs / 1000).toFixed(3)),
      diagnostics: formatDiagnostics(scopedDiagnostics)
    };
  }

  async diagnostics(filePath) {
    await this.ensureInitialized();
    const { absPath, uri, state } = this.syncDocument(filePath);
    return {
      file: absPath,
      errors: state.diagnostics.filter((d) => d.severity === 1).length,
      warnings: state.diagnostics.filter((d) => d.severity === 2).length,
      status: [...new Set(state.statusKinds)],
      diagnostics: formatDiagnostics(state.diagnostics),
      uri
    };
  }

  async hover(filePath, line, character) {
    await this.ensureInitialized();
    const { absPath, uri } = this.syncDocument(filePath);
    const result = await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: line - 1, character: character - 1 }
    });
    return { file: absPath, line, character, hover: result || null };
  }

  async definition(filePath, line, character) {
    await this.ensureInitialized();
    const { absPath, uri } = this.syncDocument(filePath);
    const result = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: line - 1, character: character - 1 }
    });
    return { file: absPath, line, character, definition: result || [] };
  }
}

class FstarMcpServer {
  constructor() {
    this.lsp = new FstarLspClient();
    this.protocolVersion = DEFAULT_PROTOCOL_VERSION;
    this.transportMode = "content-length";
    this.tools = [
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
        }
      },
      {
        name: "fstar_check_definition",
        description:
          "Verify only one top-level definition: lax up to its start, then verify through its end.",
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
        }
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
        }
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
        }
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
        }
      }
    ];

    readJsonRpcFromStdio(process.stdin, (msg, mode) => this.onMcpMessage(msg, mode), {
      allowNdjson: true
    });
  }

  send(message) {
    writeJsonRpcToStdio(process.stdout, message, this.transportMode);
  }

  sendResult(id, result) {
    this.send({ jsonrpc: JSONRPC_VERSION, id, result });
  }

  sendError(id, code, message, data) {
    this.send({
      jsonrpc: JSONRPC_VERSION,
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) }
    });
  }

  async callTool(name, args) {
    switch (name) {
      case "fstar_check_file":
        return this.lsp.verifyFile(args.file_path, args.timeout_ms ?? 30000);
      case "fstar_check_definition":
        return this.lsp.verifyDefinition(
          args.file_path,
          args.line,
          args.character ?? 1,
          args.timeout_ms ?? 30000
        );
      case "fstar_diagnostics":
        return this.lsp.diagnostics(args.file_path);
      case "fstar_hover":
        return this.lsp.hover(args.file_path, args.line, args.character);
      case "fstar_definition":
        return this.lsp.definition(args.file_path, args.line, args.character);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async onMcpMessage(msg, mode) {
    if (!msg || typeof msg !== "object") return;
    if (mode === "content-length" || mode === "ndjson") {
      this.transportMode = mode;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = msg.id;
    const method = msg.method;

    if (method === "initialize" && hasId) {
      const requested = msg.params?.protocolVersion;
      this.protocolVersion = typeof requested === "string" ? requested : DEFAULT_PROTOCOL_VERSION;
      this.sendResult(id, {
        protocolVersion: this.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fstar-lsp-mcp", version: "0.1.0" }
      });
      return;
    }

    if (method === "notifications/initialized") {
      return;
    }

    if (method === "tools/list" && hasId) {
      this.sendResult(id, { tools: this.tools });
      return;
    }

    if (method === "tools/call" && hasId) {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (!name || typeof name !== "string") {
        this.sendError(id, -32602, "Invalid params: expected tool name");
        return;
      }
      try {
        const result = await this.callTool(name, args);
        this.sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false
        });
      } catch (err) {
        this.sendResult(id, {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true
        });
      }
      return;
    }

    if (method === "ping" && hasId) {
      this.sendResult(id, {});
      return;
    }

    if (hasId) {
      this.sendError(id, -32601, `Method not found: ${method}`);
    }
  }
}

function main() {
  try {
    new FstarMcpServer();
  } catch (err) {
    console.error("Failed to start fstar-lsp-mcp:", String(err));
    process.exit(1);
  }
}

module.exports = {
  FstarLspClient,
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
  main();
}
