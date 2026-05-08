"use strict";

const path = require("path");
const { spawn } = require("child_process");

const { toAbsPath } = require("./core-utils.js");
const { loadCustomFStarArgsFromEnv } = require("./fstar-config.js");

class FstarIdeProcess {
  #workspaceRoot;
  #fstarExe;
  #customArgs;
  #proc;
  #stdoutBuffer;
  #activeIdeFile;
  #nextId;
  #pending;

  constructor(options = {}) {
    this.#workspaceRoot = path.resolve(options.workspaceRoot || process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.#fstarExe = options.fstarExe || process.env.FSTAR_EXE || "fstar.exe";
    this.#customArgs = Array.isArray(options.customArgs) ? options.customArgs : loadCustomFStarArgsFromEnv();

    this.#proc = null;
    this.#stdoutBuffer = "";
    this.#activeIdeFile = null;

    this.#nextId = 1;
    this.#pending = new Map();
  }

  isAlive() {
    return Boolean(this.#proc && this.#proc.exitCode == null && this.#proc.signalCode == null);
  }

  async ensureStartedFor(filePath) {
    if (!filePath) {
      if (this.isAlive()) return;
      return;
    }
    this.#start(filePath);
  }

  #start(filePath) {
    const targetFile = filePath ? toAbsPath(filePath) : this.#activeIdeFile;
    if (!targetFile) throw new Error("No active F* file for IDE process");

    if (this.isAlive() && this.#activeIdeFile === targetFile) return;
    if (this.isAlive() && this.#activeIdeFile !== targetFile) {
      this.#proc.kill("SIGTERM");
      this.#proc = null;
    }

    const args = ["--ide", ...this.#customArgs, targetFile];
    this.#proc = spawn(this.#fstarExe, args, {
      cwd: this.#workspaceRoot,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.#activeIdeFile = targetFile;
    this.#stdoutBuffer = "";

    this.#proc.stdout.on("data", (chunk) => this.#onStdoutChunk(chunk));
    this.#proc.stderr.on("data", (chunk) => {
      const text = String(chunk || "").trim();
      if (text) console.error(`[fstar-ide] ${text}`);
    });
    this.#proc.on("exit", (code, signal) => {
      const reason = `fstar.exe --ide exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      for (const { reject, timer } of this.#pending.values()) {
        if (timer) clearTimeout(timer);
        reject(new Error(reason));
      }
      this.#pending.clear();
    });
  }

  #onStdoutChunk(chunk) {
    this.#stdoutBuffer += String(chunk || "");
    let newlineIndex = this.#stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.#stdoutBuffer.slice(0, newlineIndex).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) this.#onMessageLine(line);
      newlineIndex = this.#stdoutBuffer.indexOf("\n");
    }
  }

  #onMessageLine(line) {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch (_err) {
      return;
    }
    const queryId = msg?.["query-id"];
    if (!queryId) return;

    const pending = this.#pending.get(queryId);
    if (!pending) return;

    if (msg.kind === "message") {
      pending.messages.push(msg);
      return;
    }
    if (msg.kind !== "response") return;

    this.#pending.delete(queryId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve({
      status: msg.status,
      response: msg.response,
      messages: pending.messages
    });
  }

  #send(payload) {
    this.#start();
    if (!this.#proc?.stdin) throw new Error("Unable to write to fstar.exe --ide stdin");
    this.#proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(query, args = {}, timeoutMs = 20000) {
    const queryId = String(this.#nextId++);
    this.#send({ "query-id": queryId, query, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(queryId);
        reject(new Error(`IDE query timed out for ${query}`));
      }, timeoutMs);
      this.#pending.set(queryId, { resolve, reject, timer, messages: [] });
    });
  }

  async close() {
    const proc = this.#proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise((resolve) => {
      const forceKillTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 2000);
      proc.once("exit", () => {
        clearTimeout(forceKillTimer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  }
}

module.exports = {
  FstarIdeProcess
};
