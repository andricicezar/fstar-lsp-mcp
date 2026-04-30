"use strict";

const path = require("path");
const { spawnSync } = require("child_process");

const {
  toAbsPath,
  formatDiagnostics,
  filterDiagnosticsByRange,
  statusKindsForRange,
  pickTopLevelSymbolAtPosition
} = require("./core-utils.js");
const { FstarIdeClient } = require("./fstar-ide-client.js");
const {
  fallbackTopLevelDefinitionRange,
  extractDefinitionIdentifier,
  collectTopLevelDefinitionEntriesFromDocumentSymbols,
  extractDefinitionsFromTextEntries,
  extractDefinitionsFromDocumentSymbols,
  extractDefinitionsFromText,
  findFirstSymbolOccurrenceInRange
} = require("./fstar-document-parser.js");

class FstarToolService {
  constructor(ideClient = null) {
    this.ide = ideClient || new FstarIdeClient();
    this.workspaceRoot = this.ide.workspaceRoot;
  }

  extractDefinitionIdentifier(text) {
    return extractDefinitionIdentifier(text);
  }

  collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols) {
    return collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols);
  }

  extractDefinitionsFromTextEntries(text) {
    return extractDefinitionsFromTextEntries(text);
  }

  extractDefinitionsFromDocumentSymbols(symbols) {
    return extractDefinitionsFromDocumentSymbols(symbols);
  }

  extractDefinitionsFromText(text) {
    return extractDefinitionsFromText(text);
  }

  async outlineFileRaw(filePath, timeoutMs = 30000) {
    if (this.ide) return this.ide.outlineFile(filePath, timeoutMs);
    return FstarIdeClient.prototype.outlineFile.call(this, filePath, timeoutMs);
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
    if (best.source === "documentSymbol" && best.range?.start?.line != null) {
      const lines = text.split(/\r?\n/);
      const expanded = fallbackTopLevelDefinitionRange(lines, {
        line: best.range.start.line,
        character: best.range.start.character || 0
      });
      if (expanded) {
        const expandedId = this.extractDefinitionIdentifier(expanded.name);
        const bestId = this.extractDefinitionIdentifier(best.name);
        if (!bestId || !expandedId || expandedId === bestId) {
          best = {
            ...best,
            range: expanded.range
          };
        }
      }
    }
    return best;
  }

  findFirstSymbolOccurrenceInRange(lines, range, symbolName) {
    return findFirstSymbolOccurrenceInRange(lines, range, symbolName);
  }

  async outlineFile(filePath, timeoutMs = 30000) {
    const rawOutline = await this.outlineFileRaw(filePath, timeoutMs);
    const { text } = this.syncDocument(filePath, { compareWithCache: true });
    const lines = text.split(/\r?\n/);

    const entries =
      rawOutline.source === "documentSymbol"
        ? this.collectTopLevelDefinitionEntriesFromDocumentSymbols(rawOutline.outline)
        : Array.isArray(rawOutline.outline)
          ? rawOutline.outline
          : [];

    const outline = entries.map((entry) => {
      const startLine = (entry?.range?.start?.line ?? 0) + 1;
      const endLine = (entry?.range?.end?.line ?? entry?.range?.start?.line ?? 0) + 1;
      const lineText = lines[startLine - 1] || "";
      const firstLine = lineText.trim() || String(entry?.name || "").trim() || "(anonymous)";
      return `${startLine}-${endLine}: ${firstLine}`;
    });

    return {
      outline: outline.join("\n ")
    };
  }

  async listDefinitions(filePath, timeoutMs = 30000) {
    const rawOutline = await this.outlineFileRaw(filePath, timeoutMs);
    return {
      file: rawOutline.file,
      source: rawOutline.source,
      definitions: this.extractDefinitionsFromDocumentSymbols(rawOutline.outline)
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
    const definitionDisplayName =
      this.extractDefinitionIdentifier(definition.name) || String(definition.name || "").trim() || "(anonymous)";
    const rawStartLine = definition?.range?.start?.line ?? 0;
    const rawEndLine = definition?.range?.end?.line ?? 0;
    const rawStartCharacter = definition?.range?.start?.character ?? 0;
    const rawEndCharacter = definition?.range?.end?.character ?? 0;
    const boundedStartLine = Math.max(0, Math.min(rawStartLine, Math.max(0, lines.length - 1)));
    const boundedEndLine = Math.max(boundedStartLine, Math.min(rawEndLine, Math.max(0, lines.length - 1)));
    const boundedStartCharacter = Math.max(0, rawStartCharacter);
    const boundedEndCharacter = Math.max(0, rawEndCharacter);

    const fallbackBodyLines = lines.slice(boundedStartLine, boundedEndLine + 1);
    if (fallbackBodyLines.length > 0) {
      fallbackBodyLines[0] = fallbackBodyLines[0].slice(boundedStartCharacter);
      const last = fallbackBodyLines.length - 1;
      if (fallbackBodyLines.length === 1) {
        fallbackBodyLines[0] = fallbackBodyLines[0].slice(0, Math.max(0, boundedEndCharacter - boundedStartCharacter));
      } else {
        fallbackBodyLines[last] = fallbackBodyLines[last].slice(0, boundedEndCharacter);
      }
    }
    let bodyText = fallbackBodyLines.join("\n");
    try {
      const printed = await this.print(absPath, definitionDisplayName, timeoutMs, {
        document: { absPath, uri, text },
        position: {
          line: definition.range.start.line,
          character: definition.range.start.character
        },
        includeBody: true
      });
      if (typeof printed?.body === "string" && printed.body.length > 0) {
        bodyText = printed.body;
      }
    } catch (error) {
      const message = String(error?.message || error || "");
      if (!message.includes("No definition location found")) {
        throw error;
      }
    }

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
      body: bodyText
    };
  }

  runMakeVerify(fileName, timeoutMs) {
    return spawnSync("make", ["verify", fileName], {
      cwd: this.workspaceRoot,
      encoding: "utf8",
      timeout: timeoutMs
    });
  }

  async verifyFile(filePath, timeoutMs = 30000) {
    const absPath = toAbsPath(filePath);
    const fileName = path.basename(absPath);
    if (path.extname(fileName) !== ".fst") {
      throw new Error(`Invalid file_path for fstar_verify_file: expected .fst file, got ${fileName}`);
    }

    const result = this.runMakeVerify(fileName, timeoutMs);
    const timedOut = result?.error?.code === "ETIMEDOUT";
    if (result?.error && !timedOut) {
      throw new Error(`Failed to run make verify for ${fileName}: ${String(result.error.message || result.error)}`);
    }
    const stdout = String(result?.stdout || "");
    const stderr = String(result?.stderr || "");
    return `${stdout}${stderr}`;
  }

  async syncScopedVerificationDocument(filePath, timeoutMs = 30000) {
    const absPath = toAbsPath(filePath);
    await this.ensureInitialized(absPath);
    const synced = this.syncDocument(absPath, { compareWithCache: true });
    const { uri, cache } = synced;
    if (cache?.lspUpdated) {
      const deadline = Date.now() + Math.max(500, Math.min(timeoutMs, 5000));
      while (Date.now() < deadline) {
        try {
          await this.request("textDocument/documentSymbol", { textDocument: { uri } }, Math.min(timeoutMs, 1500));
          break;
        } catch (_err) {
          // The upstream LSP can report "document not found" shortly after didOpen.
          // Retry briefly so verify notifications are not dropped against missing state.
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      }
    }
    return synced;
  }

  async verifyDefinition(filePath, definitionName, timeoutMs = 30000) {
    await this.ensureInitialized();
    const { absPath, uri, text } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const definition = await this.resolveDefinitionByName(uri, text, definitionName, null, timeoutMs);
    const rangeResult = await this.verifyRange(
      absPath,
      definition.range.start.line + 1,
      definition.range.end.line + 1,
      timeoutMs
    );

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
      errors: rangeResult.errors,
      warnings: rangeResult.warnings,
      status: rangeResult.status,
      timedOut: rangeResult.timedOut,
      laxPrefixTimedOut: rangeResult.laxPrefixTimedOut,
      verificationMs: rangeResult.verificationMs,
      verificationSeconds: rangeResult.verificationSeconds,
      diagnostics: rangeResult.diagnostics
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

  async getSymbolInfo(filePath, definitionName, symbolName, definitionStartLine = null, timeoutMs = 30000) {
    await this.ensureInitialized();
    const { absPath, uri, text } = await this.syncScopedVerificationDocument(filePath, timeoutMs);
    const definition = await this.resolveDefinitionByName(uri, text, definitionName, definitionStartLine, timeoutMs);
    const lines = text.split(/\r?\n/);
    const symbolOccurrence = this.findFirstSymbolOccurrenceInRange(lines, definition.range, symbolName);
    const symbolDoc = await this.documentation(absPath, symbolName, timeoutMs, {
      document: { absPath, uri, text },
      position: {
        line: symbolOccurrence.line - 1,
        character: symbolOccurrence.character - 1
      },
      includeHover: true
    });
    const symbolPrint = await this.print(absPath, symbolName, timeoutMs, {
      document: { absPath, uri, text },
      position: {
        line: symbolOccurrence.line - 1,
        character: symbolOccurrence.character - 1
      },
      includeBody: false
    });
    const symbolDefinition = symbolPrint.definitionFile
      ? { file: symbolPrint.definitionFile, line: symbolPrint.startLine }
      : null;
    const definitionDisplayName =
      this.extractDefinitionIdentifier(definition.name) || String(definition.name || "").trim() || "(anonymous)";

    return {
      file: absPath,
      line: symbolDoc.line,
      character: symbolDoc.character,
      hover: symbolDoc.hover,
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

}

for (const methodName of Object.getOwnPropertyNames(FstarIdeClient.prototype)) {
  if (methodName === "constructor") continue;
  if (Object.prototype.hasOwnProperty.call(FstarToolService.prototype, methodName)) continue;
  if (typeof FstarIdeClient.prototype[methodName] !== "function") continue;
  FstarToolService.prototype[methodName] = function forwardedIdeMethod(...args) {
    if (this.ide && typeof this.ide[methodName] === "function") {
      return this.ide[methodName](...args);
    }
    return FstarIdeClient.prototype[methodName].apply(this, args);
  };
}

Object.defineProperty(FstarToolService.prototype, "proc", {
  get() {
    if (this.ide) return this.ide.proc;
    return this._proc || null;
  },
  set(value) {
    if (this.ide) {
      this.ide.proc = value;
      return;
    }
    this._proc = value;
  },
  configurable: true
});

module.exports = {
  FstarToolService
};
