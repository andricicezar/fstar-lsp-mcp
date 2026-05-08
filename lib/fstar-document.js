"use strict";

const fs = require("fs");
const { fileURLToPath } = require("url");

const {
  toAbsPath,
  toFileUri,
  filterDiagnosticsByRange,
  statusKindsForRange
} = require("./core-utils.js");
const { collectDependencySnapshot, dependencySnapshotsEqual } = require("./fstar-dependency-scan.js");
const { FstarIdeProcess } = require("./fstar-ide-process.js");
const {
  extractOutlineEntriesFromText,
  getWordAtPosition,
  resolveLookupPosition,
  extractDefinitionBodyFromText
} = require("./fstar-document-parser.js");

class DocumentMemoryRole {
  #state;

  constructor(state) {
    this.#state = state;
  }

  #ensureFileOnDisk() {
    if (!fs.existsSync(this.#state.absPath)) throw new Error(`File not found: ${this.#state.absPath}`);
    const stat = fs.statSync(this.#state.absPath);
    if (!stat.isFile()) throw new Error(`Not a file: ${this.#state.absPath}`);
  }

  #collectDependencySnapshot(text) {
    return collectDependencySnapshot(this.#state.workspaceRoot, this.#state.absPath, text);
  }

  #computeInvalidatedPosition(previousText, nextText) {
    const previousLines = String(previousText || "").split(/\r?\n/);
    const nextLines = String(nextText || "").split(/\r?\n/);
    const maxLines = Math.max(previousLines.length, nextLines.length);
    for (let lineIndex = 0; lineIndex < maxLines; lineIndex += 1) {
      const prev = previousLines[lineIndex] || "";
      const next = nextLines[lineIndex] || "";
      if (prev === next) continue;
      const maxChars = Math.min(prev.length, next.length);
      let charIndex = 0;
      while (charIndex < maxChars && prev[charIndex] === next[charIndex]) charIndex += 1;
      return { line: lineIndex, character: charIndex };
    }
    return { line: Math.max(0, nextLines.length - 1), character: 0 };
  }

  syncFromDisk(options = {}) {
    const compareWithCache = Boolean(options.compareWithCache);
    this.#ensureFileOnDisk();

    const text = fs.readFileSync(this.#state.absPath, "utf8");
    const cachedText = compareWithCache ? this.#state.text : undefined;
    const hadCachedText = compareWithCache && this.#state.version > 0;
    const textChanged = compareWithCache ? cachedText !== text : true;

    const dependencySnapshot = compareWithCache ? this.#collectDependencySnapshot(text) : [];
    const cachedDependencies = compareWithCache ? this.#state.dependencySnapshot : undefined;
    const hadCachedDependencies = compareWithCache && this.#state.version > 0;
    const dependenciesChanged = compareWithCache
      ? !dependencySnapshotsEqual(cachedDependencies, dependencySnapshot)
      : false;

    let lspUpdated = false;

    if (this.#state.version === 0) {
      this.#state.version = 1;
      lspUpdated = true;
      this.#state.invalidatedPosition = { line: 0, character: 0 };
    } else if (!compareWithCache || textChanged || dependenciesChanged) {
      this.#state.version += 1;
      lspUpdated = true;
      if (hadCachedText && textChanged) {
        this.#state.invalidatedPosition = this.#computeInvalidatedPosition(cachedText, text);
      }
    }

    this.#state.text = text;
    if (compareWithCache) {
      this.#state.dependencySnapshot = dependencySnapshot;
    }

    this.#state.lastSyncMeta = compareWithCache
      ? {
          hadCachedText,
          textChanged,
          hadCachedDependencies,
          dependenciesChanged,
          lspUpdated
        }
      : null;

    return {
      absPath: this.#state.absPath,
      uri: this.#state.uri,
      text: this.#state.text,
      state: this.#state,
      cache: this.#state.lastSyncMeta
    };
  }

  getUri() {
    return this.#state.uri;
  }

  getText() {
    return this.#state.text;
  }

  getStateSnapshot() {
    return this.#state;
  }
}

class DocumentIdeSyncRole {
  #state;

  constructor(state) {
    this.#state = state;
  }

  #needsIdeSync(memory) {
    return Boolean(memory.getStateSnapshot().lastSyncMeta?.lspUpdated);
  }

  #buildVfsAddArgs(memory) {
    const state = memory.getStateSnapshot();
    return {
      filename: state.absPath,
      contents: state.text
    };
  }

  async ensureLoadedInIde(memory, ide, timeoutMs = 15000) {
    const state = memory.getStateSnapshot();
    await ide.ensureStarted();
    if (!this.#needsIdeSync(memory)) return;
    await ide.request("vfs-add", this.#buildVfsAddArgs(memory), timeoutMs);
  }
}

class DocumentVerificationRole {
  #state;
  #verifySettleMs;

  constructor(state, verifySettleMs) {
    this.#state = state;
    this.#verifySettleMs = verifySettleMs;
  }

  #withTimeout(promise) {
    return promise
      .then((value) => ({ ok: true, value }))
      .catch((error) => {
        if (String(error?.message || "").includes("timed out")) {
          return { ok: false, timeout: true };
        }
        throw error;
      });
  }

  #parseDiag(item) {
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
  }

  #frameStartsFromSegment(segmentResponse) {
    const lines = String(this.#state.text || "").split(/\r?\n/);
    const starts = new Set([0]);
    if (Array.isArray(segmentResponse?.decls)) {
      for (const decl of segmentResponse.decls) {
        const line = Number(decl?.def_range?.beg?.[0]);
        if (Number.isInteger(line) && line > 0) starts.add(line - 1);
      }
    }
    return [...starts].sort((a, b) => a - b).filter((line) => line >= 0 && line < lines.length);
  }

  #rebuildFrames(text, segmentResponse) {
    const lines = String(text || "").split(/\r?\n/);
    const sortedStarts = this.#frameStartsFromSegment(segmentResponse);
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
    this.#state.frames = frames;
    return frames;
  }

  #targetDepthFor(position, { lax }) {
    const lines = String(this.#state.text || "").split(/\r?\n/);
    const targetLine = Math.max(0, Math.min(position.line, Math.max(0, lines.length - 1)));
    const targetChar = Math.max(0, position.character || 0);
    let targetFrameIndex = -1;

    for (const frame of this.#state.frames) {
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

    return Math.max(0, targetFrameIndex + 1);
  }

  #retractDepthForInvalidation(invalidatedPosition) {
    let keepDepth = this.#state.pushedFrames.length;
    for (let i = 0; i < this.#state.pushedFrames.length; i += 1) {
      const frame = this.#state.pushedFrames[i];
      const endsBeforeInvalid =
        frame.end.line < invalidatedPosition.line ||
        (frame.end.line === invalidatedPosition.line && frame.end.character <= invalidatedPosition.character);
      if (!endsBeforeInvalid) {
        keepDepth = i;
        break;
      }
    }
    return keepDepth;
  }

  #frameAt(depth) {
    return this.#state.frames[depth] || null;
  }

  async #popToDepth(ide, depth, timeoutMs) {
    while (this.#state.pushedFrames.length > depth) {
      const popResult = await this.#withTimeout(ide.request("pop", {}, Math.min(timeoutMs, 10000)));
      if (!popResult.ok) return false;
      this.#state.pushedFrames.pop();
    }
    if (Number.isInteger(this.#state.laxBoundaryDepth) && this.#state.laxBoundaryDepth > depth) {
      this.#state.laxBoundaryDepth = depth;
    }
    return true;
  }

  #applyStrictReset() {
    this.#state.laxBoundaryDepth = null;
    this.#state.diagnostics = [];
    this.#state.statusFragments = [];
  }

  #recordStrictPushResult(frame, response) {
    if (Array.isArray(response) && response.length > 0) {
      this.#state.diagnostics.push(...response.map((item) => this.#parseDiag(item)));
    }
    this.#state.statusFragments.push({ kind: "ok", range: { start: frame.start, end: frame.end } });
  }

  async verifyToPosition({ memory, ideSync, ide, position, lax, timeoutMs }) {
    memory.syncFromDisk({ compareWithCache: true });
    await ideSync.ensureLoadedInIde(memory, ide, Math.min(timeoutMs, 15000));

    const { response: segmentResponse } = await ide.request(
      "segment",
      { code: this.#state.text },
      Math.min(timeoutMs, 15000)
    );
    this.#rebuildFrames(this.#state.text, segmentResponse);

    if (this.#state.invalidatedPosition) {
      const keepDepth = this.#retractDepthForInvalidation(this.#state.invalidatedPosition);
      const retracted = await this.#popToDepth(ide, keepDepth, timeoutMs);
      if (!retracted) {
        this.#state.statusKinds = ["started"];
        return "timeout";
      }
      this.#state.invalidatedPosition = null;
    }

    if (!lax) {
      let strictBaseDepth = null;
      if (Number.isInteger(this.#state.laxBoundaryDepth)) {
        strictBaseDepth = Math.max(0, Math.min(this.#state.laxBoundaryDepth, this.#state.pushedFrames.length));
      } else {
        const firstLaxIndex = this.#state.pushedFrames.findIndex((frame) => frame.mode === "lax");
        if (firstLaxIndex >= 0) strictBaseDepth = firstLaxIndex;
      }
      if (strictBaseDepth != null && this.#state.pushedFrames.length > strictBaseDepth) {
        const retracted = await this.#popToDepth(ide, strictBaseDepth, timeoutMs);
        if (!retracted) {
          this.#state.statusKinds = ["started"];
          return "timeout";
        }
      }
      this.#applyStrictReset();
    }

    const targetDepth = this.#targetDepthFor(position, { lax });
    if (this.#state.pushedFrames.length > targetDepth) {
      const retracted = await this.#popToDepth(ide, targetDepth, timeoutMs);
      if (!retracted) {
        this.#state.statusKinds = ["started"];
        return "timeout";
      }
    }

    let failed = false;
    for (let i = this.#state.pushedFrames.length; i < targetDepth; i += 1) {
      const frame = this.#frameAt(i);
      if (!frame) break;
      const mode = lax ? "lax" : "full";
      const pushResult = await this.#withTimeout(
        ide.request(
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
        this.#state.statusKinds = ["started"];
        return "timeout";
      }
      const response = pushResult.value?.response;
      if (pushResult.value?.status !== "success") {
        failed = true;
      }
      this.#state.pushedFrames.push({ ...frame, mode });
      if (!lax) {
        this.#recordStrictPushResult(frame, response);
      }
      if (
        !lax &&
        Array.isArray(response) &&
        response.some((entry) => String(entry?.level || "").toLowerCase() === "error")
      ) {
        failed = true;
      }
      if (failed) break;
    }

    if (lax) {
      this.#state.laxBoundaryDepth = targetDepth;
      this.#state.statusKinds = ["lax-ok"];
    } else if (failed) {
      this.#state.statusKinds = ["failed"];
    } else {
      this.#state.statusKinds = ["ok"];
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(this.#verifySettleMs, Math.max(0, timeoutMs))));
    return undefined;
  }
}

class DocumentLookupRole {
  #state;
  #document;

  constructor(state, document) {
    this.#state = state;
    this.#document = document;
  }

  #resolveLookupDocumentData(memory, options = {}) {
    if (options?.document?.absPath && options?.document?.uri && typeof options?.document?.text === "string") {
      return options.document;
    }
    return memory.syncFromDisk({ compareWithCache: true });
  }

  #preferredSymbolCursorOffsets(symbolName) {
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

  #hoverContentsToString(contents) {
    if (contents == null) return "";
    if (typeof contents === "string") return contents;
    if (Array.isArray(contents)) {
      return contents.map((entry) => this.#hoverContentsToString(entry)).filter(Boolean).join("\n");
    }
    if (typeof contents === "object") {
      if (typeof contents.value === "string") return contents.value;
      if (typeof contents.language === "string" && typeof contents.value === "string") return contents.value;
    }
    return "";
  }

  #extractTypeFromHoverText(hoverText, symbolName) {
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

  #extractDefinitionTarget(result) {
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

  #definitionUriToFilePath(uri) {
    if (typeof uri !== "string" || uri.length === 0) return null;
    if (!uri.startsWith("file:")) return null;
    try {
      return toAbsPath(fileURLToPath(uri));
    } catch (_err) {
      return null;
    }
  }

  #normalizeDefinitionLocation(definedAt) {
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

  async #ideLookupAtPosition(memory, ideSync, verification, ide, position, requestedInfo, timeoutMs = 20000) {
    const symbol = getWordAtPosition(this.#state.text, position.line, position.character);
    if (!symbol) return null;
    const prepState = await verification.verifyToPosition({
      memory,
      ideSync,
      ide,
      position,
      lax: true,
      timeoutMs
    });
    if (prepState === "timeout") return null;
    const { response } = await ide.request(
      "lookup",
      {
        context: "code",
        symbol,
        location: {
          filename: this.#state.absPath,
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

  async request(memory, ideSync, verification, ide, method, params, timeoutMs = 20000) {
    if (method === "textDocument/documentSymbol") {
      memory.syncFromDisk({ compareWithCache: true });
      return extractOutlineEntriesFromText(this.#state.text);
    }

    if (method === "textDocument/hover") {
      const position = params?.position || { line: 0, character: 0 };
      const symbol = await this.#ideLookupAtPosition(
        memory,
        ideSync,
        verification,
        ide,
        position,
        ["type", "documentation"],
        timeoutMs
      );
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
      const position = params?.position || { line: 0, character: 0 };
      const symbol = await this.#ideLookupAtPosition(memory, ideSync, verification, ide, position, ["defined-at"], timeoutMs);
      const location = this.#normalizeDefinitionLocation(symbol?.["defined-at"]);
      if (!location) return [];
      return [location];
    }

    throw new Error(`Unsupported request method: ${String(method)}`);
  }

  async documentation(memory, ideSync, verification, ide, symbolName, timeoutMs = 30000, options = {}) {
    const { absPath, uri, text } = this.#resolveLookupDocumentData(memory, options);
    const occurrence = resolveLookupPosition(text, symbolName, options);
    const offsets = this.#preferredSymbolCursorOffsets(symbolName);
    let hover = null;
    let resolvedLine = occurrence.line;
    let resolvedCharacter = occurrence.character;

    for (const offset of offsets) {
      const candidateCharacter = occurrence.character + offset;
      const candidateHover = await this.request(
        memory,
        ideSync,
        verification,
        ide,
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

    const hoverText = this.#hoverContentsToString(hover.contents);
    const type = this.#extractTypeFromHoverText(hoverText, symbolName);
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

  async print(memory, ideSync, verification, ide, symbolName, timeoutMs = 30000, options = {}) {
    const { absPath, uri, text } = this.#resolveLookupDocumentData(memory, options);
    const occurrence = resolveLookupPosition(text, symbolName, options);
    const definitionResult = await this.request(
      memory,
      ideSync,
      verification,
      ide,
      "textDocument/definition",
      {
        textDocument: { uri },
        position: { line: occurrence.line, character: occurrence.character }
      },
      Math.min(timeoutMs, 20000)
    );
    const target = this.#extractDefinitionTarget(definitionResult);
    if (!target) {
      throw new Error(`No definition location found for symbol '${symbolName}'`);
    }
    const definitionFile = this.#definitionUriToFilePath(target.uri);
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

    const definitionDocument = this.#document.constructor.fromFilePath(
      definitionFile,
      this.#state.workspaceRoot,
      this.#document.verifySettleMs
    );
    const definitionText = fs.readFileSync(definitionFile, "utf8");
    const body = extractDefinitionBodyFromText(definitionText, target.line, extractOutlineEntriesFromText);

    return {
      file: absPath,
      symbol: symbolName,
      definitionFile,
      startLine: body.startLine,
      endLine: body.endLine,
      body: body.body
    };
  }

  async search(memory, ideSync, verification, ide, terms, timeoutMs = 30000, options = {}) {
    const query = String(terms || "").trim();
    if (!query) throw new Error("Invalid terms: expected non-empty string");
    const { absPath } = this.#resolveLookupDocumentData(memory, options);
    const line = Number.isInteger(options?.position?.line) ? options.position.line : 0;
    const character = Number.isInteger(options?.position?.character) ? options.position.character : 0;
    const prepState = await verification.verifyToPosition({
      memory,
      ideSync,
      ide,
      position: { line: Math.max(0, line), character: Math.max(0, character) },
      lax: true,
      timeoutMs
    });
    if (prepState === "timeout") {
      return {
        file: absPath,
        terms: query,
        timedOut: true,
        results: []
      };
    }
    const result = await ide.request("search", { terms: query }, Math.min(timeoutMs, 20000));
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

  async outline(memory) {
    const { absPath, uri, text } = memory.syncFromDisk({ compareWithCache: true });
    const symbols = extractOutlineEntriesFromText(text);
    return {
      file: absPath,
      uri,
      text,
      source: "documentSymbol",
      outline: Array.isArray(symbols) ? symbols : []
    };
  }
}

class FstarDocument {
  verifySettleMs;
  #state;
  #ideProcess;
  #memory;
  #ideSync;
  #verification;
  #lookup;

  constructor({ absPath, workspaceRoot, verifySettleMs = 150, ideProcessFactory = null }) {
    this.verifySettleMs = verifySettleMs;
    this.#state = {
      absPath: toAbsPath(absPath),
      uri: toFileUri(toAbsPath(absPath)),
      workspaceRoot: toAbsPath(workspaceRoot || process.cwd()),
      version: 0,
      text: "",
      dependencySnapshot: [],
      invalidatedPosition: null,
      lastSyncMeta: null,
      frames: [],
      pushedFrames: [],
      laxBoundaryDepth: null,
      diagnostics: [],
      statusKinds: [],
      statusFragments: []
    };
    this.#ideProcess =
      typeof ideProcessFactory === "function"
        ? ideProcessFactory(this.#state.absPath, this.#state.workspaceRoot)
        : new FstarIdeProcess({ filePath: this.#state.absPath, workspaceRoot: this.#state.workspaceRoot });

    this.#memory = new DocumentMemoryRole(this.#state);
    this.#ideSync = new DocumentIdeSyncRole(this.#state);
    this.#verification = new DocumentVerificationRole(this.#state, verifySettleMs);
    this.#lookup = new DocumentLookupRole(this.#state, this);
  }

  static fromFilePath(filePath, workspaceRoot, verifySettleMs = 150, options = {}) {
    return new FstarDocument({ absPath: filePath, workspaceRoot, verifySettleMs, ...options });
  }

  getUri() {
    return this.#memory.getUri();
  }

  getText() {
    return this.#memory.getText();
  }

  async close() {
    await this.#ideProcess.close();
  }

  async verifyToPosition(position, { lax, timeoutMs }) {
    return this.#verification.verifyToPosition({
      memory: this.#memory,
      ideSync: this.#ideSync,
      ide: this.#ideProcess,
      position,
      lax,
      timeoutMs
    });
  }

  summarizeVerificationRange(range) {
    return {
      diagnostics: filterDiagnosticsByRange(this.#state.diagnostics, range),
      statusKinds: statusKindsForRange(this.#state.statusFragments, range, this.#state.statusKinds)
    };
  }

  async documentation(symbolName, timeoutMs = 30000, options = {}) {
    return this.#lookup.documentation(
      this.#memory,
      this.#ideSync,
      this.#verification,
      this.#ideProcess,
      symbolName,
      timeoutMs,
      options
    );
  }

  async print(symbolName, timeoutMs = 30000, options = {}) {
    return this.#lookup.print(
      this.#memory,
      this.#ideSync,
      this.#verification,
      this.#ideProcess,
      symbolName,
      timeoutMs,
      options
    );
  }

  async search(terms, timeoutMs = 30000, options = {}) {
    return this.#lookup.search(
      this.#memory,
      this.#ideSync,
      this.#verification,
      this.#ideProcess,
      terms,
      timeoutMs,
      options
    );
  }

  async outline(timeoutMs = 30000) {
    void timeoutMs;
    return this.#lookup.outline(this.#memory);
  }

  async request(method, params, timeoutMs = 20000) {
    return this.#lookup.request(
      this.#memory,
      this.#ideSync,
      this.#verification,
      this.#ideProcess,
      method,
      params,
      timeoutMs
    );
  }
}

module.exports = {
  FstarDocument
};
