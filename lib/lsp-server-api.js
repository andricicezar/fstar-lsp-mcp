"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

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
