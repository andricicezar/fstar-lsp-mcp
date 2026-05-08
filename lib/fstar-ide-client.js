"use strict";

const path = require("path");
const { fileURLToPath } = require("url");

const { toAbsPath } = require("./core-utils.js");
const { resolveVerifySettleMs } = require("./fstar-config.js");
const { FstarIdeProcess } = require("./fstar-ide-process.js");
const { FstarDocument } = require("./fstar-document.js");

class FstarIdeClient {
  workspaceRoot;
  verifySettleMs;
  #ideProcess;
  #docs;
  #initPromise;

  constructor() {
    this.workspaceRoot = path.resolve(process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.verifySettleMs = resolveVerifySettleMs();
    this.#ideProcess = new FstarIdeProcess({ workspaceRoot: this.workspaceRoot });
    this.#docs = new Map();
    this.#initPromise = null;
  }

  #getDocument(filePath) {
    const absPath = toAbsPath(filePath);
    const document = FstarDocument.fromFilePath(absPath, this.workspaceRoot, this.verifySettleMs);
    const existing = this.#docs.get(document.getUri());
    if (existing) return existing;
    this.#docs.set(document.getUri(), document);
    return document;
  }

  #getDocumentByUri(uri) {
    const existing = this.#docs.get(uri);
    if (existing) return existing;
    if (typeof uri !== "string" || !uri.startsWith("file:")) {
      throw new Error(`Document not synced: ${String(uri)}`);
    }
    return this.#getDocument(fileURLToPath(uri));
  }

  async close() {
    await this.#ideProcess.close();
  }

  async ensureInitialized(filePath = null) {
    if (filePath) {
      this.#initPromise = this.#ideProcess.ensureStartedFor(filePath);
      return this.#initPromise;
    }
    if (this.#ideProcess.isAlive()) return Promise.resolve();
    return Promise.resolve();
  }

  async verifyToPosition(uri, position, lax, timeoutMs) {
    await this.ensureInitialized();
    return this.#getDocumentByUri(uri).verifyToPosition(this.#ideProcess, position, { lax, timeoutMs });
  }

  summarizeVerificationRange(uri, range) {
    return this.#getDocumentByUri(uri).summarizeVerificationRange(range);
  }

  async request(method, params, timeoutMs = 20000) {
    const uri = params?.textDocument?.uri;
    if (!uri) throw new Error(`Unsupported request method: ${String(method)}`);
    const doc = this.#getDocumentByUri(uri);
    return doc.request(this.#ideProcess, method, params, timeoutMs);
  }

  async documentation(filePath, symbolName, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    return this.#getDocument(filePath).documentation(this.#ideProcess, symbolName, timeoutMs, options);
  }

  async print(filePath, symbolName, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    return this.#getDocument(filePath).print(this.#ideProcess, symbolName, timeoutMs, options);
  }

  async search(filePath, terms, timeoutMs = 30000, options = {}) {
    await this.ensureInitialized();
    return this.#getDocument(filePath).search(this.#ideProcess, terms, timeoutMs, options);
  }

  async outlineFile(filePath, timeoutMs = 30000) {
    await this.ensureInitialized();
    return this.#getDocument(filePath).outline(timeoutMs);
  }
}

module.exports = {
  FstarIdeClient
};
