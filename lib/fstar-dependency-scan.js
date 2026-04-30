"use strict";

const fs = require("fs");
const path = require("path");
const { toAbsPath } = require("./core-utils.js");

function stripCommentsForDependencyScan(text) {
  let source = String(text || "");
  source = source.replace(/\(\*[\s\S]*?\*\)/g, " ");
  source = source.replace(/\/\/.*$/gm, "");
  return source;
}

function extractDependencyModuleNames(text) {
  const source = stripCommentsForDependencyScan(text);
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

function resolveDependencyFiles(workspaceRoot, absPath, moduleName) {
  const parts = String(moduleName || "")
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];

  const roots = [workspaceRoot, path.dirname(absPath)];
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

function collectDependencySnapshot(workspaceRoot, absPath, text) {
  const root = toAbsPath(absPath);
  const visited = new Set([root]);
  const snapshot = [];
  const queue = [{ file: root, text: String(text || "") }];
  const maxVisited = 2000;

  while (queue.length > 0 && visited.size <= maxVisited) {
    const current = queue.shift();
    const modules = extractDependencyModuleNames(current.text);
    for (const moduleName of modules) {
      const dependencyFiles = resolveDependencyFiles(workspaceRoot, current.file, moduleName);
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

function dependencySnapshotsEqual(leftSnapshot, rightSnapshot) {
  const left = Array.isArray(leftSnapshot) ? leftSnapshot : [];
  const right = Array.isArray(rightSnapshot) ? rightSnapshot : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i].file !== right[i].file) return false;
    if (left[i].mtimeMs !== right[i].mtimeMs) return false;
  }
  return true;
}

module.exports = {
  collectDependencySnapshot,
  dependencySnapshotsEqual
};
