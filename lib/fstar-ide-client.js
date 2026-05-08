"use strict";

const path = require("path");

const { toAbsPath } = require("./core-utils.js");
const { resolveVerifySettleMs } = require("./fstar-config.js");
const { FstarDocument } = require("./fstar-document.js");

class FstarIdeClient {
  workspaceRoot;
  verifySettleMs;
  #docs;
  static #maxOpenDocuments = 5;

  constructor() {
    this.workspaceRoot = path.resolve(process.env.FSTAR_WORKSPACE_ROOT || process.cwd());
    this.verifySettleMs = resolveVerifySettleMs();
    this.#docs = new Map();
  }

  #touchDocument(absPath, document) {
    this.#docs.delete(absPath);
    this.#docs.set(absPath, document);
    return document;
  }

  async #evictLeastRecentlyUsedDocument() {
    const oldest = this.#docs.entries().next().value;
    if (!oldest) return;
    const [absPath, document] = oldest;
    this.#docs.delete(absPath);
    await document.close();
  }

  async #getDocument(filePath) {
    const absPath = toAbsPath(filePath);
    const existing = this.#docs.get(absPath);
    if (existing) return this.#touchDocument(absPath, existing);
    if (this.#docs.size >= FstarIdeClient.#maxOpenDocuments) {
      await this.#evictLeastRecentlyUsedDocument();
    }
    const document = FstarDocument.fromFilePath(absPath, this.workspaceRoot, this.verifySettleMs);
    return this.#touchDocument(absPath, document);
  }

  async close() {
    const documents = [...this.#docs.values()];
    this.#docs.clear();
    await Promise.all(documents.map((document) => document.close()));
  }

  async verifyToPosition(filePath, position, lax, timeoutMs, summaryRange = null) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new Error(`Document path is required: ${String(filePath)}`);
    }
    return (await this.#getDocument(filePath)).verifyToPosition(position, { lax, timeoutMs, summaryRange });
  }

  async documentation(filePath, symbolName, timeoutMs = 30000, options = {}) {
    return (await this.#getDocument(filePath)).documentation(symbolName, timeoutMs, options);
  }

  async print(filePath, symbolName, timeoutMs = 30000, options = {}) {
    return (await this.#getDocument(filePath)).print(symbolName, timeoutMs, options);
  }

  async search(filePath, terms, timeoutMs = 30000, options = {}) {
    return (await this.#getDocument(filePath)).search(terms, timeoutMs, options);
  }

  async outlineFile(filePath, timeoutMs = 30000) {
    return (await this.#getDocument(filePath)).outline(timeoutMs);
  }
}

module.exports = {
  FstarIdeClient
};
