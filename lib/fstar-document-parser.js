"use strict";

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

function extractOutlineEntriesFromText(text) {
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

function fallbackTopLevelDefinitionRange(lines, position) {
  const sourceLines = Array.isArray(lines) ? lines : [];
  const startRe = /^(let|type|val|assume|effect|new_effect|sub_effect|exception)\b/;
  const starts = [];
  for (let i = 0; i < sourceLines.length; i += 1) {
    const raw = sourceLines[i] || "";
    const trimmed = raw.trimStart();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("(*")) continue;
    if (raw.length !== trimmed.length) continue;
    if (trimmed.startsWith("#") || startRe.test(trimmed)) starts.push(i);
  }
  if (starts.length === 0) return null;

  const targetLine = Math.max(0, Number(position?.line || 0));
  let startLine = starts[0];
  for (const candidate of starts) {
    if (candidate > targetLine) break;
    startLine = candidate;
  }
  const nextStart = starts.find((candidate) => candidate > startLine);
  const endLine = nextStart === undefined ? sourceLines.length - 1 : Math.max(startLine, nextStart - 1);
  const endCharacter = (sourceLines[endLine] || "").length;
  return {
    name: (sourceLines[startLine] || "").trim(),
    kind: null,
    range: {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: endCharacter }
    },
    source: "fallback"
  };
}

function extractDefinitionIdentifier(text) {
  const source = String(text || "").trim();
  if (!source) return "";
  const declaration = /^(?:let(?:\s+rec)?|val|type|assume|effect|new_effect|sub_effect|exception)\s+([^\s(:=]+)/.exec(
    source
  );
  if (declaration?.[1]) return declaration[1];
  const firstToken = source.split(/\s+/).find(Boolean);
  return firstToken || "";
}

function collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols) {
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

function extractDefinitionsFromTextEntries(text) {
  const lines = String(text || "").split(/\r?\n/);
  const startRe = /^(let|type|val|assume|effect|new_effect|sub_effect|exception)\b/;
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] || "";
    const trimmed = raw.trimStart();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("(*")) continue;
    if (raw.length !== trimmed.length) continue;
    if (trimmed.startsWith("#") || startRe.test(trimmed)) starts.push(i);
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

function extractDefinitionsFromDocumentSymbols(symbols) {
  return collectTopLevelDefinitionEntriesFromDocumentSymbols(symbols).map((entry) => ({
    name: entry.name,
    startLine: (entry.range?.start?.line ?? 0) + 1,
    endLine: (entry.range?.end?.line ?? 0) + 1,
    startCharacter: (entry.range?.start?.character ?? 0) + 1,
    endCharacter: (entry.range?.end?.character ?? 0) + 1,
    resolver: entry.source
  }));
}

function extractDefinitionsFromText(text) {
  return extractDefinitionsFromTextEntries(text).map((entry) => ({
    name: entry.name,
    startLine: entry.range.start.line + 1,
    endLine: entry.range.end.line + 1,
    startCharacter: entry.range.start.character + 1,
    endCharacter: entry.range.end.character + 1,
    resolver: entry.source
  }));
}

function getWordAtPosition(text, line, character) {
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

function findFirstSymbolOccurrenceInText(text, symbolName) {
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

function findFirstSymbolOccurrenceInRange(lines, range, symbolName) {
  const target = String(symbolName || "").trim();
  if (!target) throw new Error("Invalid symbol_name: expected non-empty string");

  const sourceLines = Array.isArray(lines) ? lines : [];
  const startLine = Math.max(0, range?.start?.line ?? 0);
  const endLine = Math.max(startLine, range?.end?.line ?? startLine);
  const segmentLines = sourceLines.slice(startLine, endLine + 1);
  if (segmentLines.length === 0) {
    throw new Error(
      `Symbol '${target}' was not found inside definition range ${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`
    );
  }

  const firstLine = segmentLines[0] || "";
  const lastLineIndex = segmentLines.length - 1;
  const safeStart = Math.max(0, Math.min(Number(range?.start?.character || 0), firstLine.length));
  segmentLines[0] = firstLine.slice(safeStart);
  if (lastLineIndex === 0) {
    const endChar = Math.max(safeStart, Math.min(Number(range?.end?.character || 0), firstLine.length));
    segmentLines[0] = firstLine.slice(safeStart, endChar);
  } else {
    const lastLine = segmentLines[lastLineIndex] || "";
    const safeEnd = Math.max(0, Math.min(Number(range?.end?.character || 0), lastLine.length));
    segmentLines[lastLineIndex] = lastLine.slice(0, safeEnd);
  }

  try {
    const local = findFirstSymbolOccurrenceInText(segmentLines.join("\n"), target);
    const globalLine = startLine + local.line;
    const globalCharacter = local.line === 0 ? safeStart + local.character : local.character;
    return { line: globalLine + 1, character: globalCharacter + 1 };
  } catch (_err) {
    throw new Error(
      `Symbol '${target}' was not found inside definition range ${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`
    );
  }
}

function resolveLookupPosition(text, symbolName, options = {}) {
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
  return findFirstSymbolOccurrenceInText(text, symbolName);
}

function extractDefinitionBodyFromText(text, lineZeroBased, extractOutlineEntriesFromText) {
  const lines = String(text || "").split(/\r?\n/);
  if (lines.length === 0) {
    return {
      startLine: 1,
      endLine: 1,
      body: ""
    };
  }

  const targetLine = Math.max(0, Math.min(lineZeroBased, lines.length - 1));
  const starts = extractOutlineEntriesFromText(text)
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

module.exports = {
  extractOutlineEntriesFromText,
  fallbackTopLevelDefinitionRange,
  extractDefinitionIdentifier,
  collectTopLevelDefinitionEntriesFromDocumentSymbols,
  extractDefinitionsFromTextEntries,
  extractDefinitionsFromDocumentSymbols,
  extractDefinitionsFromText,
  getWordAtPosition,
  findFirstSymbolOccurrenceInText,
  findFirstSymbolOccurrenceInRange,
  resolveLookupPosition,
  extractDefinitionBodyFromText
};
