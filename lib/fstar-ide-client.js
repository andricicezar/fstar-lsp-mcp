"use strict";

const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");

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

  #documentUriForFilePath(filePath) {
    return pathToFileURL(toAbsPath(filePath)).toString();
  }

  #touchDocument(uri, document) {
    this.#docs.delete(uri);
    this.#docs.set(uri, document);
    return document;
  }

  async #evictLeastRecentlyUsedDocument() {
    const oldest = this.#docs.entries().next().value;
    if (!oldest) return;
    const [uri, document] = oldest;
    this.#docs.delete(uri);
    await document.close();
  }

  async #getDocument(filePath) {
    const absPath = toAbsPath(filePath);
    const uri = this.#documentUriForFilePath(absPath);
    const existing = this.#docs.get(uri);
    if (existing) return this.#touchDocument(uri, existing);
    if (this.#docs.size >= FstarIdeClient.#maxOpenDocuments) {
      await this.#evictLeastRecentlyUsedDocument();
    }
    const document = FstarDocument.fromFilePath(absPath, this.workspaceRoot, this.verifySettleMs);
    return this.#touchDocument(document.getUri(), document);
  }

  #requireDocumentByUri(uri) {
    const existing = this.#docs.get(uri);
    if (existing) return this.#touchDocument(uri, existing);
    throw new Error(`Document not cached: ${String(uri)}`);
  }

  async close() {
    const documents = [...this.#docs.values()];
    this.#docs.clear();
    await Promise.all(documents.map((document) => document.close()));
  }

  async verifyToPosition(uri, position, lax, timeoutMs) {
    if (typeof uri !== "string" || !uri.startsWith("file:")) {
      throw new Error(`Document not synced: ${String(uri)}`);
    }
    return (await this.#getDocument(fileURLToPath(uri))).verifyToPosition(position, { lax, timeoutMs });
  }

  summarizeVerificationRange(uri, range) {
    return this.#requireDocumentByUri(uri).summarizeVerificationRange(range);
  }

  async request(method, params, timeoutMs = 20000) {
    const uri = params?.textDocument?.uri;
    if (!uri) throw new Error(`Unsupported request method: ${String(method)}`);
    if (typeof uri !== "string" || !uri.startsWith("file:")) {
      throw new Error(`Document not synced: ${String(uri)}`);
    }
    return (await this.#getDocument(fileURLToPath(uri))).request(method, params, timeoutMs);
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
