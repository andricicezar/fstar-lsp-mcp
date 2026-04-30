"use strict";

const path = require("path");
const { pathToFileURL } = require("url");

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
    const raw = lines[i] || "";
    const trimmed = raw.trimStart();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("(*")) continue;
    if (raw.length !== trimmed.length) continue;
    if (trimmed.startsWith("#") || startRe.test(trimmed)) starts.push(i);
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

module.exports = {
  toAbsPath,
  toFileUri,
  formatDiagnostics,
  comparePosition,
  rangesOverlap,
  filterDiagnosticsByRange,
  statusKindsForRange,
  rangeContainsPosition,
  pickTopLevelSymbolAtPosition,
  fallbackTopLevelDefinitionRange
};
