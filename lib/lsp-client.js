"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { fileURLToPath } = require("url");

const {
  JSONRPC_VERSION,
  VERIFY_SETTLE_MS,
  readJsonRpcFromStdio,
  writeJsonRpcToStdio,
  toAbsPath,
  toFileUri,
  formatDiagnostics,
  filterDiagnosticsByRange,
  statusKindsForRange,
  pickTopLevelSymbolAtPosition,
  fallbackTopLevelDefinitionRange,
  scheduleWaiterResolve
} = require("./lsp-common.js");

class FstarLspClient {
  constructor() {
    const projectRoot = path.resolve(__dirname, "..");
    const driverPath =
      process.env.LSP_DRIVER_PATH ||
      process.env.FSTAR_LSP_DRIVER_PATH ||
      path.join(projectRoot, "scripts", "lsp-driver.js");
    this.workspaceRoot = path.resolve(process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.driverPath = driverPath;
    this.customFStarArgs = this.loadCustomFStarArgs();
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

  loadCustomFStarArgs() {
    const argsFile = process.env.FSTAR_LSP_ARGS_FILE;
    if (argsFile) {
      const argsPath = path.resolve(argsFile);
      if (!fs.existsSync(argsPath)) {
        throw new Error(`FSTAR_LSP_ARGS_FILE does not exist: ${argsPath}`);
      }
      return fs
        .readFileSync(argsPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    }

    const rawArgs = process.env.FSTAR_LSP_CUSTOM_ARGS;
    if (!rawArgs) return [];

    try {
      const parsed = JSON.parse(rawArgs);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        return parsed;
      }
    } catch (_err) {
      // Backward-compatible fallback: split by whitespace.
    }

    return rawArgs
      .split(/\s+/)
      .map((arg) => arg.trim())
      .filter((arg) => arg.length > 0);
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
            customFStarArgs: this.customFStarArgs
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

  collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols) {
    if (!Array.isArray(symbols) || symbols.length === 0) return [];

    const hasDocumentSymbols = symbols.some((symbol) => symbol?.range?.start && symbol?.range?.end);
    if (hasDocumentSymbols) {
      let candidates = symbols.filter((symbol) => symbol?.range?.start && symbol?.range?.end);
      if (candidates.length === 1 && Array.isArray(candidates[0].children) && candidates[0].children.length > 0) {
        const children = candidates[0].children.filter((symbol) => symbol?.range?.start && symbol?.range?.end);
        if (children.length > 0) candidates = children;
      }
      return candidates.map((symbol) => ({
        name: symbol.name || "(anonymous)",
        kind: symbol.kind ?? null,
        range: symbol.range,
        source: "documentSymbol"
      }));
    }

    const symbolInfos = symbols.filter((symbol) => symbol?.location?.range?.start && symbol?.location?.range?.end);
    const topLevel = symbolInfos.filter((symbol) => !symbol.containerName);
    const candidates = topLevel.length > 0 ? topLevel : symbolInfos;
    return candidates.map((symbol) => ({
      name: symbol.name || "(anonymous)",
      kind: symbol.kind ?? null,
      range: symbol.location.range,
      source: "documentSymbol"
    }));
  }

  extractDefinitionIdentifier(text) {
    const source = String(text || "").trim();
    if (!source) return "";
    const declaration = /^(?:let(?:\s+rec)?|val|type|assume|effect|new_effect|sub_effect|exception)\s+([^\s(:=]+)/.exec(
      source
    );
    if (declaration?.[1]) return declaration[1];
    const firstToken = source.split(/\s+/).find(Boolean);
    return firstToken || "";
  }

  extractDefinitionsFromTextEntries(text) {
    const lines = text.split(/\r?\n/);
    const startRe = /^(let|type|val|assume|effect|new_effect|sub_effect|exception)\b/;
    const starts = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = (lines[i] || "").trimStart();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("(*")) continue;
      if (startRe.test(trimmed)) starts.push(i);
    }

    return starts.map((startLine, index) => {
      const nextStart = starts[index + 1];
      const endLine = nextStart === undefined ? lines.length - 1 : Math.max(startLine, nextStart - 1);
      return {
        name: (lines[startLine] || "").trim() || "(anonymous)",
        kind: null,
        range: {
          start: { line: startLine, character: 0 },
          end: { line: endLine, character: (lines[endLine] || "").length }
        },
        source: "fallback"
      };
    });
  }

  extractDefinitionsFromDocumentSymbols(symbols) {
    return this.collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols).map((entry) => ({
      name: entry.name,
      startLine: (entry.range?.start?.line ?? 0) + 1,
      endLine: (entry.range?.end?.line ?? 0) + 1,
      startCharacter: (entry.range?.start?.character ?? 0) + 1,
      endCharacter: (entry.range?.end?.character ?? 0) + 1,
      resolver: entry.source
    }));
  }

  extractDefinitionsFromText(text) {
    return this.extractDefinitionsFromTextEntries(text).map((entry) => ({
      name: entry.name,
      startLine: entry.range.start.line + 1,
      endLine: entry.range.end.line + 1,
      startCharacter: entry.range.start.character + 1,
      endCharacter: entry.range.end.character + 1,
      resolver: entry.source
    }));
  }

  async resolveDefinitionByName(uri, text, definitionName, definitionStartLine = null, timeoutMs = 30000) {
    const requestedName = String(definitionName || "").trim();
    if (!requestedName) throw new Error("Invalid definition_name: expected non-empty string");

    let candidates = [];
    try {
      const symbols = await this.request(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
        Math.min(timeoutMs, 20000)
      );
      candidates = this.collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols);
    } catch (_err) {
      // Fallback to text-based extraction when documentSymbol is unavailable.
    }
    if (candidates.length === 0) {
      candidates = this.extractDefinitionsFromTextEntries(text);
    }

    const requestedStartLine = definitionStartLine == null ? null : Number(definitionStartLine) - 1;
    if (requestedStartLine != null && (!Number.isInteger(requestedStartLine) || requestedStartLine < 0)) {
      throw new Error(`Invalid definition_start_line: expected integer >= 1, got ${String(definitionStartLine)}`);
    }

    if (requestedStartLine != null) {
      const atRequestedLine = candidates.filter((candidate) => candidate.range?.start?.line === requestedStartLine);
      if (atRequestedLine.length === 1) return atRequestedLine[0];
      if (atRequestedLine.length === 0) {
        throw new Error(
          `Could not find definition '${requestedName}' starting at line ${requestedStartLine + 1}`
        );
      }
      candidates = atRequestedLine;
    }

    const requestedIdentifier = this.extractDefinitionIdentifier(requestedName);
    let best = null;
    let bestScore = -1;
    for (const candidate of candidates) {
      const candidateName = String(candidate.name || "").trim();
      const candidateIdentifier = this.extractDefinitionIdentifier(candidateName);
      let score = 0;
      if (candidateName === requestedName) score += 100;
      if (candidateIdentifier && requestedIdentifier && candidateIdentifier === requestedIdentifier) score += 80;
      if (candidateIdentifier && candidateIdentifier === requestedName) score += 70;
      if (candidateName.includes(requestedName) || requestedName.includes(candidateName)) score += 40;
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    if (!best || bestScore <= 0) {
      throw new Error(`Could not find definition '${requestedName}' in ${uri}`);
    }
    return best;
  }

  findFirstSymbolOccurrenceInRange(lines, range, symbolName) {
    const target = String(symbolName || "").trim();
    if (!target) throw new Error("Invalid symbol_name: expected non-empty string");
    const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const boundaryPattern = new RegExp(`(^|[^A-Za-z0-9_'])(${escapeRegExp(target)})(?=$|[^A-Za-z0-9_'])`);

    for (let lineIndex = range.start.line; lineIndex <= range.end.line; lineIndex += 1) {
      const line = lines[lineIndex] || "";
      const segmentStart = lineIndex === range.start.line ? range.start.character : 0;
      const segmentEnd = lineIndex === range.end.line ? range.end.character : line.length;
      const safeStart = Math.max(0, Math.min(segmentStart, line.length));
      const safeEnd = Math.max(safeStart, Math.min(segmentEnd, line.length));
      const segment = line.slice(safeStart, safeEnd);

      const boundaryMatch = boundaryPattern.exec(segment);
      if (boundaryMatch) {
        const symbolOffset = safeStart + boundaryMatch.index + boundaryMatch[1].length;
        return { line: lineIndex + 1, character: symbolOffset + 1, matchLength: target.length };
      }

      const fallbackOffset = segment.indexOf(target);
      if (fallbackOffset >= 0) {
        return { line: lineIndex + 1, character: safeStart + fallbackOffset + 1, matchLength: target.length };
      }
    }

    throw new Error(
      `Symbol '${target}' was not found inside definition range ${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`
    );
  }

  getPreferredSymbolCursorOffsets(symbolName, matchLength) {
    const target = String(symbolName || "").trim();
    const maxLength = Number.isInteger(matchLength) && matchLength > 0 ? matchLength : Math.max(target.length, 1);
    const offsets = [];

    const lastDotIndex = target.lastIndexOf(".");
    if (lastDotIndex >= 0 && lastDotIndex + 1 < target.length) {
      offsets.push(lastDotIndex + 1);
    }

    const identifierPattern = /[A-Za-z_][A-Za-z0-9_']*/g;
    const identifierMatches = Array.from(target.matchAll(identifierPattern));
    if (identifierMatches.length > 0) {
      const lastIdentifierIndex = identifierMatches[identifierMatches.length - 1].index;
      if (Number.isInteger(lastIdentifierIndex)) offsets.push(lastIdentifierIndex);
    }

    offsets.push(0);
    for (let i = 0; i < maxLength; i += 1) offsets.push(i);

    const unique = [];
    const seen = new Set();
    for (const offset of offsets) {
      if (!Number.isInteger(offset) || offset < 0 || offset >= maxLength) continue;
      if (seen.has(offset)) continue;
      seen.add(offset);
      unique.push(offset);
    }
    if (unique.length === 0) unique.push(0);
    return unique;
  }

  async resolveHoverForSymbolOccurrence(uri, occurrence, symbolName) {
    const offsets = this.getPreferredSymbolCursorOffsets(symbolName, occurrence.matchLength);
    const fallbackCharacter = occurrence.character + offsets[0];

    for (const offset of offsets) {
      const character = occurrence.character + offset;
      const hover = await this.request("textDocument/hover", {
        textDocument: { uri },
        position: { line: occurrence.line - 1, character: character - 1 }
      });
      if (hover) {
        return {
          line: occurrence.line,
          character,
          hover
        };
      }
    }

    return {
      line: occurrence.line,
      character: fallbackCharacter,
      hover: null
    };
  }

  extractDefinitionLocationFromLspResult(result) {
    const location = Array.isArray(result) ? result[0] : result;
    if (!location || typeof location !== "object") return null;
    const uri = location.targetUri || location.uri || null;
    const range = location.targetSelectionRange || location.targetRange || location.range || null;
    const line = range?.start?.line == null ? null : range.start.line + 1;
    let file = null;
    if (typeof uri === "string" && uri.length > 0) {
      try {
        file = uri.startsWith("file:") ? toAbsPath(fileURLToPath(uri)) : uri;
      } catch (_err) {
        file = uri;
      }
    }
    if (file == null && line == null) return null;
    return { file, line };
  }

  async listDefinitions(filePath, timeoutMs = 30000) {
    await this.ensureInitialized();
    const { absPath, uri, text } = await this.syncScopedVerificationDocument(filePath, timeoutMs);

    let definitions = [];
    try {
      const symbols = await this.request(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
        Math.min(timeoutMs, 20000)
      );
      definitions = this.extractDefinitionsFromDocumentSymbols(symbols);
    } catch (_err) {
      // Fallback to text-based extraction when documentSymbol is unavailable.
    }

    if (definitions.length === 0) {
      definitions = this.extractDefinitionsFromText(text);
    }

    return {
      file: absPath,
      definitions
    };
  }

  async getDefinitionBody(
    filePath,
    line = null,
    definitionName = null,
    definitionStartLine = null,
    character = 1,
    timeoutMs = 30000
  ) {
    await this.ensureInitialized();
    const { absPath, uri, text } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const lines = text.split(/\r?\n/);

    const hasLine = line != null;
    const hasDefinitionName = String(definitionName || "").trim().length > 0;
    if (!hasLine && !hasDefinitionName) {
      throw new Error("Invalid params: provide either line or definition_name");
    }

    let definition;
    if (hasLine) {
      const lineNumber = Number(line);
      if (!Number.isInteger(lineNumber) || lineNumber < 1) {
        throw new Error(`Invalid line: expected integer >= 1, got ${String(line)}`);
      }
      const columnNumber = Number(character);
      if (!Number.isInteger(columnNumber) || columnNumber < 1) {
        throw new Error(`Invalid character: expected integer >= 1, got ${String(character)}`);
      }
      definition = await this.resolveDefinitionAtPosition(uri, text, lineNumber - 1, columnNumber - 1);
    } else {
      definition = await this.resolveDefinitionByName(uri, text, definitionName, definitionStartLine, timeoutMs);
    }

    const rawStartLine = definition?.range?.start?.line ?? 0;
    const rawEndLine = definition?.range?.end?.line ?? 0;
    const rawStartCharacter = definition?.range?.start?.character ?? 0;
    const rawEndCharacter = definition?.range?.end?.character ?? 0;

    const startLine = Math.max(0, Math.min(rawStartLine, Math.max(0, lines.length - 1)));
    const endLine = Math.max(startLine, Math.min(rawEndLine, Math.max(0, lines.length - 1)));
    const startCharacter = Math.max(0, rawStartCharacter);
    const endCharacter = Math.max(0, rawEndCharacter);

    const bodyLines = lines.slice(startLine, endLine + 1);
    if (bodyLines.length > 0) {
      bodyLines[0] = bodyLines[0].slice(startCharacter);
      const last = bodyLines.length - 1;
      if (bodyLines.length === 1) {
        bodyLines[0] = bodyLines[0].slice(0, Math.max(0, endCharacter - startCharacter));
      } else {
        bodyLines[last] = bodyLines[last].slice(0, endCharacter);
      }
    }
    const definitionDisplayName =
      this.extractDefinitionIdentifier(definition.name) || String(definition.name || "").trim() || "(anonymous)";

    return {
      file: absPath,
      definition: {
        name: definitionDisplayName,
        kind: definition.kind ?? null,
        resolver: definition.source,
        startLine: definition.range.start.line + 1,
        startCharacter: definition.range.start.character + 1,
        endLine: definition.range.end.line + 1,
        endCharacter: definition.range.end.character + 1
      },
      body: bodyLines.join("\n")
    };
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

  async syncScopedVerificationDocument(filePath, timeoutMs = 30000) {
    const synced = this.syncDocument(filePath, { compareWithCache: true });
    const { uri, cache } = synced;
    if (cache?.lspUpdated) {
      try {
        await this.request("textDocument/documentSymbol", { textDocument: { uri } }, Math.min(timeoutMs, 20000));
      } catch (_err) {
        // Best-effort sync barrier for refreshed text.
      }
    }
    return synced;
  }

  async verifyDefinition(filePath, line, character = 1, timeoutMs = 30000) {
    const startedAt = Date.now();
    await this.ensureInitialized();
    const { absPath, uri, text, state } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const definition = await this.resolveDefinitionAtPosition(uri, text, line - 1, character - 1);

    let laxPrefixTimedOut = false;
    const prefixState = await this.verifyToPosition(uri, state, definition.range.start, true, timeoutMs);
    laxPrefixTimedOut = prefixState === "timeout";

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

  async verifyRange(filePath, startLine, endLine, timeoutMs = 30000) {
    const startedAt = Date.now();
    await this.ensureInitialized();
    const { absPath, uri, text, state } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const lines = text.split(/\r?\n/);

    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error(`Invalid start_line: expected integer >= 1, got ${String(startLine)}`);
    }
    if (!Number.isInteger(endLine) || endLine < 1) {
      throw new Error(`Invalid end_line: expected integer >= 1, got ${String(endLine)}`);
    }
    if (startLine > endLine) {
      throw new Error(`Invalid range: start_line (${startLine}) must be <= end_line (${endLine})`);
    }
    if (startLine > lines.length) {
      throw new Error(`Invalid start_line: ${startLine} exceeds file line count (${lines.length})`);
    }
    if (endLine > lines.length) {
      throw new Error(`Invalid end_line: ${endLine} exceeds file line count (${lines.length})`);
    }

    const range = {
      start: { line: startLine - 1, character: 0 },
      end: { line: endLine - 1, character: (lines[endLine - 1] || "").length }
    };

    const prefixState = await this.verifyToPosition(uri, state, range.start, true, timeoutMs);
    const verifyState = await this.verifyToPosition(uri, state, range.end, false, timeoutMs);
    const verificationMs = Date.now() - startedAt;
    const scopedDiagnostics = filterDiagnosticsByRange(state.diagnostics, range);
    const scopedStatusKinds = statusKindsForRange(state.statusFragments, range, state.statusKinds);

    return {
      file: absPath,
      range: {
        startLine: range.start.line + 1,
        startCharacter: range.start.character + 1,
        endLine: range.end.line + 1,
        endCharacter: range.end.character + 1
      },
      errors: scopedDiagnostics.filter((d) => d.severity === 1).length,
      warnings: scopedDiagnostics.filter((d) => d.severity === 2).length,
      status: scopedStatusKinds,
      timedOut: verifyState === "timeout",
      laxPrefixTimedOut: prefixState === "timeout",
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

  async getSymbolInfo(filePath, definitionName, symbolName, definitionStartLine = null, timeoutMs = 30000) {
    await this.ensureInitialized();
    const { absPath, uri, text } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const definition = await this.resolveDefinitionByName(uri, text, definitionName, definitionStartLine, timeoutMs);
    const lines = text.split(/\r?\n/);
    const symbolOccurrence = this.findFirstSymbolOccurrenceInRange(lines, definition.range, symbolName);
    const symbolHover = await this.resolveHoverForSymbolOccurrence(uri, symbolOccurrence, symbolName);
    const definitionResult = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: symbolHover.line - 1, character: symbolHover.character - 1 }
    });
    const symbolDefinition = this.extractDefinitionLocationFromLspResult(definitionResult);
    const definitionDisplayName =
      this.extractDefinitionIdentifier(definition.name) || String(definition.name || "").trim() || "(anonymous)";

    return {
      file: absPath,
      line: symbolHover.line,
      character: symbolHover.character,
      hover: symbolHover.hover,
      symbolDefinition,
      definition: {
        name: definitionDisplayName,
        resolver: definition.source,
        startLine: definition.range.start.line + 1,
        startCharacter: definition.range.start.character + 1,
        endLine: definition.range.end.line + 1,
        endCharacter: definition.range.end.character + 1
      },
      symbol: symbolName
    };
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

module.exports = {
  FstarLspClient
};
