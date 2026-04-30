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

module.exports = {
  extractOutlineEntriesFromText
};
