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
  scheduleWaiterResolve
} = require("./lsp-common.js");

const FSTAR_OUTLINE_HEADERS = [
  "open",
  "module",
  "include",
  "friend",
  "let",
  "let rec",
  "val",
  "and",
  "assume",
  "exception",
  "effect",
  "new_effect",
  "sub_effect",
  "new_effect_for_free",
  "layered_effect",
  "kind",
  "type",
  "class",
  "instance"
];

const FSTAR_OUTLINE_QUALIFIERS = [
  "new",
  "abstract",
  "logic",
  "assume",
  "visible",
  "unfold",
  "irreducible",
  "inline_for_extraction",
  "noeq",
  "noextract",
  "unopteq",
  "private",
  "opaque",
  "total",
  "default",
  "reifiable",
  "reflectable"
];

function escapeRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildOutlineAlternation(values) {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map((value) => escapeRegexLiteral(value))
    .join("|");
}

class FstarLspServerApi {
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
    this.fileDependencyCache = new Map(); // absPath -> [{ file, mtimeMs }]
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
            verifyOnOpen: false,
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
      const hasTerminal = state.statusKinds.some((k) => {
        if (k === "ok" || k === "failed") return true;
        return waiter.lax && k === "lax-ok";
      });
      const terminal = state.statusKinds.length > 0 && !hasProgress && hasTerminal;
      if (waiter.lax) {
        if (terminal && waiter.sawProgress) {
          waiter.terminalSeen = true;
          scheduleWaiterResolve(state, waiter, waiter.settleMs);
        }
        return;
      }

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

  stripCommentsForDependencyScan(text) {
    let source = String(text || "");
    source = source.replace(/\(\*[\s\S]*?\*\)/g, " ");
    source = source.replace(/\/\/.*$/gm, "");
    return source;
  }

  extractDependencyModuleNames(text) {
    const source = this.stripCommentsForDependencyScan(text);
    const dependencies = new Set();
    const openOrInclude = /^\s*(?:open|include)\s+([A-Z][A-Za-z0-9_']*(?:\.[A-Z][A-Za-z0-9_']*)*)\b/gm;
    const moduleAlias = /^\s*module\s+[A-Z][A-Za-z0-9_']*\s*=\s*([A-Z][A-Za-z0-9_']*(?:\.[A-Za-z0-9_']+)*)\b/gm;

    let match;
    while ((match = openOrInclude.exec(source)) !== null) {
      dependencies.add(match[1]);
      if (match[0].length === 0) openOrInclude.lastIndex += 1;
    }
    while ((match = moduleAlias.exec(source)) !== null) {
      dependencies.add(match[1]);
      if (match[0].length === 0) moduleAlias.lastIndex += 1;
    }
    return [...dependencies];
  }

  resolveDependencyFiles(absPath, moduleName) {
    const parts = String(moduleName || "")
      .split(".")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return [];

    const roots = [this.workspaceRoot, path.dirname(absPath)];
    const exts = [".fsti", ".fst"];
    const resolved = [];
    const seen = new Set();

    for (const root of roots) {
      for (const ext of exts) {
        const candidate = toAbsPath(path.join(root, ...parts) + ext);
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        try {
          if (!fs.existsSync(candidate)) continue;
          const stat = fs.statSync(candidate);
          if (!stat.isFile()) continue;
          resolved.push(candidate);
        } catch (_err) {
          // Ignore dependency candidates that cannot be read.
        }
      }
    }

    return resolved;
  }

  collectDependencySnapshot(absPath, text) {
    const root = toAbsPath(absPath);
    const visited = new Set([root]);
    const snapshot = [];
    const queue = [{ file: root, text: String(text || "") }];
    const maxVisited = 2000;

    while (queue.length > 0 && visited.size <= maxVisited) {
      const current = queue.shift();
      const modules = this.extractDependencyModuleNames(current.text);
      for (const moduleName of modules) {
        const dependencyFiles = this.resolveDependencyFiles(current.file, moduleName);
        for (const dependencyPath of dependencyFiles) {
          if (visited.has(dependencyPath)) continue;
          visited.add(dependencyPath);
          try {
            const stat = fs.statSync(dependencyPath);
            if (!stat.isFile()) continue;
            const dependencyText = fs.readFileSync(dependencyPath, "utf8");
            snapshot.push({
              file: dependencyPath,
              mtimeMs: stat.mtimeMs
            });
            queue.push({ file: dependencyPath, text: dependencyText });
          } catch (_err) {
            // Ignore dependency files that disappear or cannot be read.
          }
        }
      }
    }

    snapshot.sort((left, right) => left.file.localeCompare(right.file));
    return snapshot;
  }

  dependencySnapshotsEqual(leftSnapshot, rightSnapshot) {
    const left = Array.isArray(leftSnapshot) ? leftSnapshot : [];
    const right = Array.isArray(rightSnapshot) ? rightSnapshot : [];
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (left[i].file !== right[i].file) return false;
      if (left[i].mtimeMs !== right[i].mtimeMs) return false;
    }
    return true;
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
    const dependencySnapshot = compareWithCache ? this.collectDependencySnapshot(absPath, text) : [];
    const cachedDependencies = compareWithCache ? this.fileDependencyCache.get(absPath) : undefined;
    const hadCachedDependencies = compareWithCache && cachedDependencies !== undefined;
    const dependenciesChanged = compareWithCache
      ? !this.dependencySnapshotsEqual(cachedDependencies, dependencySnapshot)
      : false;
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
    } else if (!compareWithCache || textChanged || dependenciesChanged) {
      state.version += 1;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: state.version },
        contentChanges: [{ text }]
      });
      lspUpdated = true;
    }
    if (compareWithCache) {
      this.fileTextCache.set(absPath, text);
      this.fileDependencyCache.set(absPath, dependencySnapshot);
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
            hadCachedDependencies,
            dependenciesChanged,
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
    if (lax) {
      this.notify("$/fstar/verifyToPosition", { uri, position, lax: true });
      await new Promise((resolve) => {
        setTimeout(resolve, Math.max(VERIFY_SETTLE_MS, Math.min(timeoutMs, VERIFY_SETTLE_MS * 4)));
      });
      return undefined;
    }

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
        lax: false,
        sawProgress: false,
        terminalSeen: false,
        settleMs: VERIFY_SETTLE_MS,
        startDiagVersion: state.diagVersion
      };
      this.notify("$/fstar/verifyToPosition", { uri, position, lax });
    });
  }

  findFirstSymbolOccurrenceInText(text, symbolName) {
    const target = String(symbolName || "").trim();
    if (!target) throw new Error("Invalid symbol_name: expected non-empty string");
    const boundaryPattern = new RegExp(`(^|[^A-Za-z0-9_'])(${escapeRegexLiteral(target)})(?=$|[^A-Za-z0-9_'])`);
    const lines = String(text || "").split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] || "";
      const boundaryMatch = boundaryPattern.exec(line);
      if (boundaryMatch) {
        return {
          line: lineIndex,
          character: boundaryMatch.index + boundaryMatch[1].length
        };
      }
      const fallbackOffset = line.indexOf(target);
      if (fallbackOffset >= 0) {
        return {
          line: lineIndex,
          character: fallbackOffset
        };
      }
    }
    throw new Error(`Could not find symbol '${target}' in file`);
  }

  getPreferredSymbolCursorOffsets(symbolName) {
    const target = String(symbolName || "").trim();
    const maxLength = Math.max(target.length, 1);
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

  resolveLookupDocument(filePath, options = {}) {
    if (options?.document?.absPath && options?.document?.uri && typeof options?.document?.text === "string") {
      return options.document;
    }
    return this.syncDocument(filePath, { compareWithCache: true });
  }

  resolveLookupPosition(text, symbolName, options = {}) {
    const line = options?.position?.line;
    const character = options?.position?.character;
    if (Number.isInteger(line) && line >= 0 && Number.isInteger(character) && character >= 0) {
      const lines = String(text || "").split(/\r?\n/);
      if (line < lines.length) {
        const lineText = lines[line] || "";
        const target = String(symbolName || "").trim();
        if (target) {
          let symbolCharacter = lineText.indexOf(target, character);
          if (symbolCharacter < 0) symbolCharacter = lineText.indexOf(target);
          if (symbolCharacter >= 0) {
            return { line, character: symbolCharacter };
          }
        }
      }
      return { line, character };
    }
    return this.findFirstSymbolOccurrenceInText(text, symbolName);
  }

  hoverContentsToString(contents) {
    if (contents == null) return "";
    if (typeof contents === "string") return contents;
    if (Array.isArray(contents)) {
      return contents.map((entry) => this.hoverContentsToString(entry)).filter(Boolean).join("\n");
    }
    if (typeof contents === "object") {
      if (typeof contents.value === "string") return contents.value;
      if (typeof contents.language === "string" && typeof contents.value === "string") return contents.value;
    }
    return "";
  }

  extractTypeFromHoverText(hoverText, symbolName) {
    let text = String(hoverText || "").trim();
    const fence = /```(?:[^\n]*)\n([\s\S]*?)```/m.exec(text);
    if (fence?.[1]) text = fence[1].trim();

    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const target = String(symbolName || "").trim();
    if (lines.length === 0) return "";

    if (target && lines[0] === `${target}:`) {
      return lines.slice(1).join("\n").trim();
    }
    if (lines.length > 1 && lines[0].endsWith(":")) {
      return lines.slice(1).join("\n").trim();
    }
    if (lines.length === 1) {
      const colon = lines[0].indexOf(":");
      if (colon > 0 && colon + 1 < lines[0].length) {
        return lines[0].slice(colon + 1).trim();
      }
    }
    return lines.join("\n").trim();
  }

  extractDefinitionTarget(result) {
    const location = Array.isArray(result) ? result[0] : result;
    if (!location || typeof location !== "object") return null;
    const uri = location.targetUri || location.uri || null;
    const range = location.targetSelectionRange || location.targetRange || location.range || null;
    if (!uri || !range) return null;
    return {
      uri,
      line: Math.max(0, range.start?.line ?? 0)
    };
  }

  definitionUriToFilePath(uri) {
    if (typeof uri !== "string" || uri.length === 0) return null;
    if (!uri.startsWith("file:")) return null;
    try {
      return toAbsPath(fileURLToPath(uri));
    } catch (_err) {
      return null;
    }
  }

  extractDefinitionBodyFromText(text, lineZeroBased) {
    const lines = String(text || "").split(/\r?\n/);
    if (lines.length === 0) {
      return {
        startLine: 1,
        endLine: 1,
        body: ""
      };
    }

    const targetLine = Math.max(0, Math.min(lineZeroBased, lines.length - 1));
    const starts = this.extractOutlineEntriesFromText(text)
      .map((entry) => entry?.range?.start?.line)
      .filter((value) => Number.isInteger(value))
      .sort((a, b) => a - b);

    let start = targetLine;
    for (let i = starts.length - 1; i >= 0; i -= 1) {
      if (starts[i] <= targetLine) {
        start = starts[i];
        break;
      }
    }
    let end = lines.length - 1;
    for (const candidate of starts) {
      if (candidate > start) {
        end = candidate - 1;
        break;
      }
    }
    if (end < start) end = start;

    return {
      startLine: start + 1,
      endLine: end + 1,
      body: lines.slice(start, end + 1).join("\n").trimEnd()
    };
  }

  async documentation(filePath, symbolName, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    const { absPath, uri, text } = this.resolveLookupDocument(filePath, options);
    const occurrence = this.resolveLookupPosition(text, symbolName, options);
    const offsets = this.getPreferredSymbolCursorOffsets(symbolName);
    let hover = null;
    let resolvedLine = occurrence.line;
    let resolvedCharacter = occurrence.character;

    for (const offset of offsets) {
      const candidateCharacter = occurrence.character + offset;
      const candidateHover = await this.request(
        "textDocument/hover",
        {
          textDocument: { uri },
          position: { line: occurrence.line, character: candidateCharacter }
        },
        Math.min(timeoutMs, 20000)
      );
      if (candidateHover) {
        hover = candidateHover;
        resolvedCharacter = candidateCharacter;
        break;
      }
    }

    if (!hover) {
      throw new Error(`No hover/type information found for symbol '${symbolName}'`);
    }

    const hoverText = this.hoverContentsToString(hover.contents);
    const type = this.extractTypeFromHoverText(hoverText, symbolName);
    if (!type) {
      throw new Error(`No type information found for symbol '${symbolName}'`);
    }

    const result = {
      file: absPath,
      symbol: symbolName,
      line: resolvedLine + 1,
      character: resolvedCharacter + 1,
      type
    };
    if (options?.includeHover) {
      result.hover = hover;
    }
    return result;
  }

  async print(filePath, symbolName, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    const { absPath, uri, text } = this.resolveLookupDocument(filePath, options);
    const occurrence = this.resolveLookupPosition(text, symbolName, options);
    const definitionResult = await this.request(
      "textDocument/definition",
      {
        textDocument: { uri },
        position: { line: occurrence.line, character: occurrence.character }
      },
      Math.min(timeoutMs, 20000)
    );
    const target = this.extractDefinitionTarget(definitionResult);
    if (!target) {
      throw new Error(`No definition location found for symbol '${symbolName}'`);
    }
    const definitionFile = this.definitionUriToFilePath(target.uri);
    if (!definitionFile) {
      throw new Error(`Definition URI is not a local file: ${String(target.uri)}`);
    }
    const includeBody = options?.includeBody !== false;

    if (!includeBody) {
      return {
        file: absPath,
        symbol: symbolName,
        definitionFile,
        startLine: target.line + 1,
        endLine: target.line + 1,
        body: null
      };
    }

    const { text: definitionText } = this.syncDocument(definitionFile, { compareWithCache: true });
    const body = this.extractDefinitionBodyFromText(definitionText, target.line);

    return {
      file: absPath,
      symbol: symbolName,
      definitionFile,
      startLine: body.startLine,
      endLine: body.endLine,
      body: body.body
    };
  }

  extractOutlineEntriesFromText(text) {
    const sourceText = String(text || "");
    const qualifierPattern = buildOutlineAlternation(FSTAR_OUTLINE_QUALIFIERS);
    const headerPattern = buildOutlineAlternation(FSTAR_OUTLINE_HEADERS);
    const blockHeader = new RegExp(`^(?:(?:${qualifierPattern})[ \\n])*(?:${headerPattern}) `, "gm");

    const lines = sourceText.split(/\r?\n/);
    const lineStartOffsets = [];
    let offset = 0;
    for (let i = 0; i < lines.length; i += 1) {
      lineStartOffsets.push(offset);
      offset += (lines[i] || "").length;
      if (i < lines.length - 1) {
        if (sourceText.startsWith("\r\n", offset)) offset += 2;
        else if (sourceText[offset] === "\n" || sourceText[offset] === "\r") offset += 1;
      }
    }

    const symbols = [];
    let lineIndex = 0;
    let match;
    while ((match = blockHeader.exec(sourceText)) !== null) {
      const matchOffset = match.index;
      while (lineIndex + 1 < lineStartOffsets.length && lineStartOffsets[lineIndex + 1] <= matchOffset) {
        lineIndex += 1;
      }
      const line = lines[lineIndex] || "";
      const name = line.trim();
      if (!name) continue;
      const startCharacter = Math.max(0, matchOffset - lineStartOffsets[lineIndex]);
      symbols.push({
        name,
        kind: null,
        range: {
          start: { line: lineIndex, character: startCharacter },
          end: { line: lineIndex, character: line.length }
        },
        source: "emacsOutlineRegex"
      });
      if (match[0].length === 0) blockHeader.lastIndex += 1;
    }
    return symbols;
  }

  async outlineFile(filePath, timeoutMs = 30000) {
    await this.ensureInitialized();
    const { absPath, uri, text } = this.syncDocument(filePath, { compareWithCache: true });

    try {
      const symbols = await this.request(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
        Math.min(timeoutMs, 20000)
      );
      return {
        file: absPath,
        uri,
        source: "documentSymbol",
        outline: Array.isArray(symbols) ? symbols : []
      };
    } catch (_err) {
      return {
        file: absPath,
        uri,
        source: "emacsOutlineRegex",
        outline: this.extractOutlineEntriesFromText(text)
      };
    }
  }
}

module.exports = {
  FstarLspServerApi
};
