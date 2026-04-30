"use strict";

const fs = require("fs");
const path = require("path");

function resolveVerifySettleMs(env = process.env) {
  const value = Number(env.FSTAR_LSP_VERIFY_SETTLE_MS || 150);
  if (!Number.isFinite(value) || value < 0) return 150;
  return value;
}

function loadCustomFStarArgsFromEnv(env = process.env) {
  const argsFile = env.FSTAR_LSP_ARGS_FILE;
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

  const rawArgs = env.FSTAR_LSP_CUSTOM_ARGS;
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

module.exports = {
  resolveVerifySettleMs,
  loadCustomFStarArgsFromEnv
};
