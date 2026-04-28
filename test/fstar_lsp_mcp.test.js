const test = require("node:test");
const assert = require("node:assert/strict");

const { FstarLspClient, FstarMcpServer } = require("../fstar_lsp_mcp.js");

function range(startLine, startCharacter, endLine, endCharacter) {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter }
  };
}

function diag(severity, line, character, message = "diag") {
  return {
    severity,
    range: range(line, character, line, character + 1),
    message
  };
}

test("verifyFile reports full diagnostics and final position", async () => {
  const client = Object.create(FstarLspClient.prototype);
  const state = {
    diagnostics: [diag(1, 2, 4, "error"), diag(2, 5, 1, "warning")],
    statusKinds: ["started", "ok"]
  };
  const calls = [];

  client.ensureInitialized = async () => {};
  client.syncDocument = () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "line1\nline2",
    state
  });
  client.verifyToPosition = async (_uri, _state, position, lax) => {
    calls.push({ position, lax });
    return "ok";
  };

  const out = await client.verifyFile("/tmp/Module.fst", 1234);

  assert.equal(out.file, "/tmp/Module.fst");
  assert.equal(out.errors, 1);
  assert.equal(out.warnings, 1);
  assert.deepEqual(out.status, ["started", "ok"]);
  assert.equal(out.timedOut, false);
  assert.equal(out.diagnostics.length, 2);
  assert.deepEqual(calls, [{ position: { line: 1, character: 5 }, lax: false }]);
});

test("verifyDefinition laxes to target start and scopes diagnostics to definition range", async () => {
  const client = Object.create(FstarLspClient.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(10, 0, 20, 0)
  };
  const state = {
    diagnostics: [
      diag(1, 5, 2, "outside-error"),
      diag(1, 14, 6, "inside-error"),
      diag(2, 20, 0, "inside-warning")
    ],
    statusKinds: ["failed", "ok"],
    statusFragments: [
      { kind: "failed", range: range(3, 0, 8, 0) },
      { kind: "ok", range: range(10, 0, 20, 0) }
    ]
  };
  const calls = [];

  client.ensureInitialized = async () => {};
  client.syncDocument = () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "x\ny",
    state,
    cache: { lspUpdated: false }
  });
  client.resolveDefinitionAtPosition = async () => definition;
  client.verifyToPosition = async (_uri, _state, position, lax) => {
    calls.push({ position, lax });
    return "ok";
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", 15, 1, 5000);

  assert.deepEqual(calls, [
    { position: { line: 10, character: 0 }, lax: true },
    { position: { line: 20, character: 0 }, lax: false }
  ]);
  assert.equal(out.errors, 1);
  assert.equal(out.warnings, 1);
  assert.deepEqual(out.status, ["ok"]);
  assert.deepEqual(
    out.diagnostics.map((d) => d.message),
    ["inside-error", "inside-warning"]
  );
  assert.deepEqual(
    out.diagnostics.map((d) => d.line),
    [15, 21]
  );
});

test("verifyDefinition marks laxPrefixTimedOut when lax phase times out", async () => {
  const client = Object.create(FstarLspClient.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(4, 0, 9, 0)
  };
  const state = {
    diagnostics: [],
    statusKinds: ["ok"],
    statusFragments: [{ kind: "ok", range: definition.range }]
  };
  let step = 0;

  client.ensureInitialized = async () => {};
  client.syncDocument = () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "x",
    state,
    cache: { lspUpdated: false }
  });
  client.resolveDefinitionAtPosition = async () => definition;
  client.verifyToPosition = async () => {
    step += 1;
    return step === 1 ? "timeout" : "ok";
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", 5, 1, 5000);

  assert.equal(out.laxPrefixTimedOut, true);
  assert.equal(out.timedOut, false);
});

test("verifyDefinition marks timedOut when strict phase times out", async () => {
  const client = Object.create(FstarLspClient.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(4, 0, 9, 0)
  };
  const state = {
    diagnostics: [],
    statusKinds: ["started"],
    statusFragments: []
  };
  let step = 0;

  client.ensureInitialized = async () => {};
  client.syncDocument = () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "x",
    state,
    cache: { lspUpdated: false }
  });
  client.resolveDefinitionAtPosition = async () => definition;
  client.verifyToPosition = async () => {
    step += 1;
    return step === 2 ? "timeout" : "ok";
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", 5, 1, 5000);

  assert.equal(out.laxPrefixTimedOut, false);
  assert.equal(out.timedOut, true);
});

test("callTool routes fstar_check_file and fstar_check_definition", async () => {
  const server = Object.create(FstarMcpServer.prototype);
  const seen = {};
  server.lsp = {
    async verifyFile(filePath, timeoutMs) {
      seen.file = [filePath, timeoutMs];
      return { ok: "file" };
    },
    async verifyDefinition(filePath, line, character, timeoutMs) {
      seen.definition = [filePath, line, character, timeoutMs];
      return { ok: "definition" };
    },
    async diagnostics() {
      return {};
    },
    async hover() {
      return {};
    },
    async definition() {
      return {};
    }
  };

  const fileOut = await server.callTool("fstar_check_file", {
    file_path: "A.fst",
    timeout_ms: 123
  });
  const defOut = await server.callTool("fstar_check_definition", {
    file_path: "B.fst",
    line: 7,
    timeout_ms: 456
  });

  assert.deepEqual(seen.file, ["A.fst", 123]);
  assert.deepEqual(seen.definition, ["B.fst", 7, 1, 456]);
  assert.deepEqual(fileOut, { ok: "file" });
  assert.deepEqual(defOut, { ok: "definition" });
});
