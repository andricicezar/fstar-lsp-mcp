"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { fileURLToPath } = require("url");

const {
  toAbsPath,
  toFileUri
} = require("./lsp-common.js");

const VERIFY_SETTLE_MS = Number(process.env.FSTAR_LSP_VERIFY_SETTLE_MS || 150);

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
    this.workspaceRoot = path.resolve(process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.customFStarArgs = this.loadCustomFStarArgs();
    this.proc = null;
    this.stdoutBuffer = "";
    this.activeIdeFile = null;

    this.nextId = 1;
    this.pending = new Map();
    this.docs = new Map(); // uri -> doc state
    this.fileTextCache = new Map(); // absPath -> last synced text
    this.fileDependencyCache = new Map(); // absPath -> [{ file, mtimeMs }]
    this.initPromise = null;
  }

  ensureDocState(uri) {
    if (!this.docs.has(uri)) {
      this.docs.set(uri, {
        version: 0,
        absPath: null,
        text: "",
        diagnostics: [],
        statusKinds: [],
        statusFragments: [],
        frames: [],
        pushedFrames: [],
        laxBoundaryDepth: null,
        invalidatedPosition: null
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

  startIdeProcess(filePath = null) {
    const targetFile = filePath ? toAbsPath(filePath) : this.activeIdeFile;
    if (!targetFile) throw new Error("No active F* file for IDE process");
    const alive = this.proc && this.proc.exitCode == null && this.proc.signalCode == null;
    if (alive && this.activeIdeFile === targetFile) return;
    if (alive && this.activeIdeFile !== targetFile) {
      this.proc.kill("SIGTERM");
      this.proc = null;
    }
    const exe = process.env.FSTAR_EXE || "fstar.exe";
    const args = ["--ide", ...this.customFStarArgs, targetFile];
    this.proc = spawn(exe, args, {
      cwd: this.workspaceRoot,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.activeIdeFile = targetFile;
    this.stdoutBuffer = "";
    this.proc.stdout.on("data", (chunk) => this.onIdeStdoutChunk(chunk));
    this.proc.stderr.on("data", (chunk) => {
      const text = String(chunk || "").trim();
      if (text) console.error(`[fstar-ide] ${text}`);
    });
    this.proc.on("exit", (code, signal) => {
      const reason = `fstar.exe --ide exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      for (const { reject, timer } of this.pending.values()) {
        if (timer) clearTimeout(timer);
        reject(new Error(reason));
      }
      this.pending.clear();
    });
  }

  onIdeStdoutChunk(chunk) {
    this.stdoutBuffer += String(chunk || "");
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) this.onIdeMessageLine(line);
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  onIdeMessageLine(line) {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch (_err) {
      return;
    }
    const queryId = msg?.["query-id"];
    if (!queryId) return;
    const pending = this.pending.get(queryId);
    if (!pending) return;
    if (msg.kind === "message") {
      pending.messages.push(msg);
      return;
    }
    if (msg.kind !== "response") return;
    this.pending.delete(queryId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve({
      status: msg.status,
      response: msg.response,
      messages: pending.messages
    });
  }

  sendIdeQuery(payload) {
    this.startIdeProcess();
    if (!this.proc?.stdin) throw new Error("Unable to write to fstar.exe --ide stdin");
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  ideRequest(query, args = {}, timeoutMs = 20000) {
    const queryId = String(this.nextId++);
    this.sendIdeQuery({ "query-id": queryId, query, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(queryId);
        reject(new Error(`IDE query timed out for ${query}`));
      }, timeoutMs);
      this.pending.set(queryId, { resolve, reject, timer, messages: [] });
    });
  }

  async ensureInitialized(filePath = null) {
    if (filePath) {
      this.initPromise = Promise.resolve().then(() => this.startIdeProcess(filePath));
      return this.initPromise;
    }
    if (this.proc && this.proc.exitCode == null && this.proc.signalCode == null) {
      return Promise.resolve();
    }
    return Promise.resolve();
  }

  notify(_method, _params) {}

  getDocStateByUri(uri) {
    const state = this.docs.get(uri);
    if (!state) throw new Error(`Document not synced: ${String(uri)}`);
    return state;
  }

  getWordAtPosition(text, line, character) {
    const lines = String(text || "").split(/\r?\n/);
    if (!Number.isInteger(line) || line < 0 || line >= lines.length) return "";
    const lineText = lines[line] || "";
    const bounded = Math.max(0, Math.min(Number(character) || 0, lineText.length));
    const isIdent = (ch) => /[A-Za-z0-9_'.]/.test(ch);
    let start = bounded;
    while (start > 0 && isIdent(lineText[start - 1])) start -= 1;
    let end = bounded;
    while (end < lineText.length && isIdent(lineText[end])) end += 1;
    const token = lineText.slice(start, end).trim();
    if (token) return token;
    const rhs = lineText.slice(bounded);
    const match = /[A-Za-z_][A-Za-z0-9_'.]*/.exec(rhs);
    return match ? match[0] : "";
  }

  normalizeDefinitionLocation(definedAt) {
    if (!definedAt || typeof definedAt !== "object") return null;
    const fname = definedAt.fname;
    const beg = Array.isArray(definedAt.beg) ? definedAt.beg : null;
    const end = Array.isArray(definedAt.end) ? definedAt.end : null;
    if (!fname || !beg || !end) return null;
    return {
      uri: toFileUri(toAbsPath(fname)),
      range: {
        start: { line: Math.max(0, Number(beg[0] || 1) - 1), character: Math.max(0, Number(beg[1] || 0)) },
        end: { line: Math.max(0, Number(end[0] || beg[0] || 1) - 1), character: Math.max(0, Number(end[1] || 0)) }
      }
    };
  }

  async ideLookupAtPosition(uri, position, requestedInfo, timeoutMs = 20000) {
    const state = this.getDocStateByUri(uri);
    const symbol = this.getWordAtPosition(state.text, position.line, position.character);
    if (!symbol) return null;
    const prepState = await this.verifyToPosition(uri, state, position, true, timeoutMs);
    if (prepState === "timeout") return null;
    const { response } = await this.ideRequest(
      "lookup",
      {
        context: "code",
        symbol,
        location: {
          filename: state.absPath,
          line: position.line + 1,
          column: position.character + 1
        },
        "requested-info": requestedInfo
      },
      timeoutMs
    );
    if (!response || typeof response !== "object") return null;
    return response;
  }

  async request(method, params, timeoutMs = 20000) {
    if (method === "textDocument/documentSymbol") {
      const uri = params?.textDocument?.uri;
      const state = this.getDocStateByUri(uri);
      return this.extractOutlineEntriesFromText(state.text);
    }

    if (method === "textDocument/hover") {
      const uri = params?.textDocument?.uri;
      const position = params?.position || { line: 0, character: 0 };
      const symbol = await this.ideLookupAtPosition(uri, position, ["type", "documentation"], timeoutMs);
      if (!symbol) return null;
      const chunks = [];
      if (typeof symbol.type === "string" && symbol.type.trim()) chunks.push(symbol.type.trim());
      if (typeof symbol.documentation === "string" && symbol.documentation.trim()) {
        chunks.push(symbol.documentation.trim());
      }
      if (chunks.length === 0) return null;
      return { contents: { kind: "plaintext", value: chunks.join("\n\n") } };
    }

    if (method === "textDocument/definition") {
      const uri = params?.textDocument?.uri;
      const position = params?.position || { line: 0, character: 0 };
      const symbol = await this.ideLookupAtPosition(uri, position, ["defined-at"], timeoutMs);
      const location = this.normalizeDefinitionLocation(symbol?.["defined-at"]);
      if (!location) return [];
      return [location];
    }

    throw new Error(`Unsupported request method: ${String(method)}`);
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

    const updateInvalidatedPosition = () => {
      if (!hadCachedText || !textChanged) return;
      const previousLines = String(cachedText || "").split(/\r?\n/);
      const nextLines = String(text || "").split(/\r?\n/);
      const maxLines = Math.max(previousLines.length, nextLines.length);
      for (let lineIndex = 0; lineIndex < maxLines; lineIndex += 1) {
        const prev = previousLines[lineIndex] || "";
        const next = nextLines[lineIndex] || "";
        if (prev === next) continue;
        const maxChars = Math.min(prev.length, next.length);
        let charIndex = 0;
        while (charIndex < maxChars && prev[charIndex] === next[charIndex]) charIndex += 1;
        state.invalidatedPosition = { line: lineIndex, character: charIndex };
        return;
      }
      state.invalidatedPosition = { line: Math.max(0, nextLines.length - 1), character: 0 };
    };

    state.absPath = absPath;
    state.text = text;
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
      state.invalidatedPosition = { line: 0, character: 0 };
    } else if (!compareWithCache || textChanged || dependenciesChanged) {
      state.version += 1;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: state.version },
        contentChanges: [{ text }]
      });
      lspUpdated = true;
      updateInvalidatedPosition();
    }

    if (lspUpdated && this.proc) {
      this.ideRequest(
        "vfs-add",
        {
          filename: absPath,
          contents: text
        },
        15000
      ).catch((_err) => {});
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
    await this.ensureInitialized();
    const docState = this.getDocStateByUri(uri);
    const lines = String(docState.text || "").split(/\r?\n/);
    const parseDiag = (item) => {
      const level = String(item?.level || "").toLowerCase();
      const severity = level === "warning" ? 2 : 1;
      const primaryRange = Array.isArray(item?.ranges) && item.ranges.length > 0 ? item.ranges[0] : null;
      const beg = primaryRange?.beg;
      const end = primaryRange?.end;
      const startLine = Math.max(0, Number(Array.isArray(beg) ? beg[0] : 1) - 1);
      const startCharacter = Math.max(0, Number(Array.isArray(beg) ? beg[1] : 0));
      const endLine = Math.max(startLine, Number(Array.isArray(end) ? end[0] : startLine + 1) - 1);
      const endCharacter = Math.max(0, Number(Array.isArray(end) ? end[1] : startCharacter + 1));
      return {
        severity,
        message: String(item?.message || "F* verification error").trim(),
        range: {
          start: { line: startLine, character: startCharacter },
          end: { line: endLine, character: endCharacter }
        }
      };
    };
    const withTimeout = async (promise) => {
      try {
        return { ok: true, value: await promise };
      } catch (error) {
        if (String(error?.message || "").includes("timed out")) {
          return { ok: false, timeout: true };
        }
        throw error;
      }
    };

    const { response: segmentResponse } = await this.ideRequest(
      "segment",
      { code: docState.text },
      Math.min(timeoutMs, 15000)
    );
    const starts = new Set([0]);
    if (Array.isArray(segmentResponse?.decls)) {
      for (const decl of segmentResponse.decls) {
        const line = Number(decl?.def_range?.beg?.[0]);
        if (Number.isInteger(line) && line > 0) starts.add(line - 1);
      }
    }
    const sortedStarts = [...starts].sort((a, b) => a - b).filter((line) => line >= 0 && line < lines.length);
    const frames = [];
    for (let i = 0; i < sortedStarts.length; i += 1) {
      const startLine = sortedStarts[i];
      const endLine = i + 1 < sortedStarts.length ? sortedStarts[i + 1] - 1 : Math.max(0, lines.length - 1);
      if (endLine < startLine) continue;
      frames.push({
        index: i,
        start: { line: startLine, character: 0 },
        end: { line: endLine, character: (lines[endLine] || "").length },
        code: `${lines.slice(startLine, endLine + 1).join("\n")}\n`
      });
    }
    docState.frames = frames;

    const targetLine = Math.max(0, Math.min(position.line, Math.max(0, lines.length - 1)));
    const targetChar = Math.max(0, position.character || 0);
    let targetFrameIndex = -1;
    for (const frame of frames) {
      if (frame.start.line < targetLine) {
        targetFrameIndex = frame.index;
        continue;
      }
      if (frame.start.line === targetLine) {
        if (targetChar > frame.start.character || !lax) targetFrameIndex = frame.index;
        break;
      }
      break;
    }

    const popToDepth = async (depth) => {
      while (docState.pushedFrames.length > depth) {
        const popResult = await withTimeout(this.ideRequest("pop", {}, Math.min(timeoutMs, 10000)));
        if (!popResult.ok) return false;
        docState.pushedFrames.pop();
      }
      if (Number.isInteger(docState.laxBoundaryDepth) && docState.laxBoundaryDepth > depth) {
        docState.laxBoundaryDepth = depth;
      }
      return true;
    };

    if (docState.invalidatedPosition) {
      let keepDepth = docState.pushedFrames.length;
      for (let i = 0; i < docState.pushedFrames.length; i += 1) {
        const frame = docState.pushedFrames[i];
        const invalid = docState.invalidatedPosition;
        const endsBeforeInvalid =
          frame.end.line < invalid.line ||
          (frame.end.line === invalid.line && frame.end.character <= invalid.character);
        if (!endsBeforeInvalid) {
          keepDepth = i;
          break;
        }
      }
      const retracted = await popToDepth(keepDepth);
      if (!retracted) {
        docState.statusKinds = ["started"];
        return "timeout";
      }
      docState.invalidatedPosition = null;
    }

    if (!lax) {
      let strictBaseDepth = null;
      if (Number.isInteger(docState.laxBoundaryDepth)) {
        strictBaseDepth = Math.max(0, Math.min(docState.laxBoundaryDepth, docState.pushedFrames.length));
      } else {
        const firstLaxIndex = docState.pushedFrames.findIndex((frame) => frame.mode === "lax");
        if (firstLaxIndex >= 0) strictBaseDepth = firstLaxIndex;
      }
      if (strictBaseDepth != null && docState.pushedFrames.length > strictBaseDepth) {
        const retracted = await popToDepth(strictBaseDepth);
        if (!retracted) {
          docState.statusKinds = ["started"];
          return "timeout";
        }
      }
      docState.laxBoundaryDepth = null;
      docState.diagnostics = [];
      docState.statusFragments = [];
    }

    const targetDepth = Math.max(0, targetFrameIndex + 1);
    if (docState.pushedFrames.length > targetDepth) {
      const retracted = await popToDepth(targetDepth);
      if (!retracted) {
        docState.statusKinds = ["started"];
        return "timeout";
      }
    }

    let failed = false;
    for (let i = docState.pushedFrames.length; i < targetDepth; i += 1) {
      const frame = frames[i];
      if (!frame) break;
      const mode = lax ? "lax" : "full";
      const pushResult = await withTimeout(
        this.ideRequest(
          "push",
          {
            kind: mode,
            line: frame.start.line + 1,
            column: 1,
            code: frame.code
          },
          timeoutMs
        )
      );
      if (!pushResult.ok) {
        docState.statusKinds = ["started"];
        return "timeout";
      }
      const response = pushResult.value?.response;
      if (!lax && Array.isArray(response) && response.length > 0) {
        docState.diagnostics.push(...response.map(parseDiag));
      }
      if (pushResult.value?.status !== "success") {
        failed = true;
        break;
      }
      docState.pushedFrames.push({ ...frame, mode });
      if (!lax) {
        docState.statusFragments.push({ kind: "ok", range: { start: frame.start, end: frame.end } });
      }
      if (!lax && Array.isArray(response) && response.some((entry) => String(entry?.level || "").toLowerCase() === "error")) {
        failed = true;
        break;
      }
    }

    if (lax) {
      docState.laxBoundaryDepth = targetDepth;
      docState.statusKinds = ["lax-ok"];
    } else if (failed) {
      docState.statusKinds = ["failed"];
    } else {
      docState.statusKinds = ["ok"];
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(VERIFY_SETTLE_MS, Math.max(0, timeoutMs))));
    return undefined;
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

  async search(filePath, terms, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    const query = String(terms || "").trim();
    if (!query) throw new Error("Invalid terms: expected non-empty string");
    const { absPath, uri, state } = this.resolveLookupDocument(filePath, options);
    const line = Number.isInteger(options?.position?.line) ? options.position.line : 0;
    const character = Number.isInteger(options?.position?.character) ? options.position.character : 0;
    const prepState = await this.verifyToPosition(
      uri,
      state,
      { line: Math.max(0, line), character: Math.max(0, character) },
      true,
      timeoutMs
    );
    if (prepState === "timeout") {
      return {
        file: absPath,
        terms: query,
        timedOut: true,
        results: []
      };
    }
    const result = await this.ideRequest("search", { terms: query }, Math.min(timeoutMs, 20000));
    if (result.status !== "success") {
      const raw = result?.response;
      const message =
        typeof raw === "string"
          ? raw
          : raw && typeof raw === "object" && raw.message
            ? raw.message
            : "search failed";
      throw new Error(`IDE search failed for '${query}': ${message}`);
    }
    return {
      file: absPath,
      terms: query,
      timedOut: false,
      results: Array.isArray(result.response) ? result.response : result.response == null ? [] : [result.response]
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
