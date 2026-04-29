const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");

const { FstarLspClient, FstarMcpServer } = require("../main.js");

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

const VERIFY_RANGE_FIXTURE_PATH = path.resolve(__dirname, "TestVerifyRange.fst");
const HAS_FSTAR_EXE = !spawnSync("fstar.exe", ["--version"], { stdio: "ignore" }).error;

async function stopLspClient(client) {
  const proc = client?.proc;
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

async function runVerifyRangeToolOnFixture(startLine, endLine, timeoutMs = 90000) {
  const server = new FstarMcpServer();
  try {
    return await server.callTool("fstar_verify_range", {
      file_path: VERIFY_RANGE_FIXTURE_PATH,
      start_line: startLine,
      end_line: endLine,
      timeout_ms: timeoutMs
    });
  } finally {
    await stopLspClient(server.lsp);
  }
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

test("listDefinitions returns top-level definitions from document symbols", async () => {
  const client = Object.create(FstarLspClient.prototype);
  client.ensureInitialized = async () => {};
  client.syncScopedVerificationDocument = async () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "module Module\nlet a = 1\nlet b = 2"
  });
  client.request = async (method) => {
    assert.equal(method, "textDocument/documentSymbol");
    return [
      {
        name: "Module",
        range: range(0, 0, 3, 0),
        children: [
          { name: "let a", range: range(1, 0, 1, 9) },
          { name: "let b", range: range(2, 0, 2, 9) }
        ]
      }
    ];
  };
  client.extractDefinitionsFromDocumentSymbols = FstarLspClient.prototype.extractDefinitionsFromDocumentSymbols;
  client.extractDefinitionsFromText = FstarLspClient.prototype.extractDefinitionsFromText;

  const out = await client.listDefinitions("/tmp/Module.fst", 5000);

  assert.equal(out.file, "/tmp/Module.fst");
  assert.deepEqual(
    out.definitions.map((d) => ({ name: d.name, startLine: d.startLine, endLine: d.endLine, resolver: d.resolver })),
    [
      { name: "let a", startLine: 2, endLine: 2, resolver: "documentSymbol" },
      { name: "let b", startLine: 3, endLine: 3, resolver: "documentSymbol" }
    ]
  );
});

test("listDefinitions falls back to text parsing when symbols are unavailable", async () => {
  const client = Object.create(FstarLspClient.prototype);
  client.ensureInitialized = async () => {};
  client.syncScopedVerificationDocument = async () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "module Module\n\nlet a = assert True\nlet b = assert False\n"
  });
  client.request = async () => {
    throw new Error("documentSymbol unavailable");
  };
  client.extractDefinitionsFromDocumentSymbols = FstarLspClient.prototype.extractDefinitionsFromDocumentSymbols;
  client.extractDefinitionsFromText = FstarLspClient.prototype.extractDefinitionsFromText;

  const out = await client.listDefinitions("/tmp/Module.fst", 5000);

  assert.equal(out.file, "/tmp/Module.fst");
  assert.deepEqual(
    out.definitions.map((d) => ({ name: d.name, startLine: d.startLine, endLine: d.endLine, resolver: d.resolver })),
    [
      { name: "let a = assert True", startLine: 3, endLine: 3, resolver: "fallback" },
      { name: "let b = assert False", startLine: 4, endLine: 5, resolver: "fallback" }
    ]
  );
});

test("verifyRange laxes to start line and verifies through end line", async () => {
  const client = Object.create(FstarLspClient.prototype);
  const state = {
    diagnostics: [
      diag(1, 1, 0, "outside-error"),
      diag(1, 3, 2, "inside-error"),
      diag(2, 4, 1, "inside-warning")
    ],
    statusKinds: ["failed", "ok"],
    statusFragments: [
      { kind: "failed", range: range(0, 0, 1, 0) },
      { kind: "ok", range: range(2, 0, 4, 8) }
    ]
  };
  const calls = [];

  client.ensureInitialized = async () => {};
  client.syncScopedVerificationDocument = async () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "line1\nline2\nline3\nline4\nline5",
    state
  });
  client.verifyToPosition = async (_uri, _state, position, lax) => {
    calls.push({ position, lax });
    return "ok";
  };

  const out = await client.verifyRange("/tmp/Module.fst", 3, 5, 5000);

  assert.deepEqual(calls, [
    { position: { line: 2, character: 0 }, lax: true },
    { position: { line: 4, character: 5 }, lax: false }
  ]);
  assert.equal(out.errors, 1);
  assert.equal(out.warnings, 1);
  assert.deepEqual(out.status, ["ok"]);
  assert.deepEqual(
    out.diagnostics.map((d) => d.message),
    ["inside-error", "inside-warning"]
  );
});

test("verifyRange validates line bounds", async () => {
  const client = Object.create(FstarLspClient.prototype);
  client.ensureInitialized = async () => {};
  client.syncScopedVerificationDocument = async () => ({
    absPath: "/tmp/Module.fst",
    uri: "file:///tmp/Module.fst",
    text: "line1\nline2",
    state: { diagnostics: [], statusKinds: [], statusFragments: [] }
  });

  await assert.rejects(
    () => client.verifyRange("/tmp/Module.fst", 3, 3, 5000),
    /Invalid start_line: 3 exceeds file line count \(2\)/
  );
  await assert.rejects(
    () => client.verifyRange("/tmp/Module.fst", 1, 3, 5000),
    /Invalid end_line: 3 exceeds file line count \(2\)/
  );
  await assert.rejects(
    () => client.verifyRange("/tmp/Module.fst", 2, 1, 5000),
    /Invalid range: start_line \(2\) must be <= end_line \(1\)/
  );
});

test(
  "fstar_verify_range tool succeeds for TestVerifyRange.fst on range 4:4",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(4, 4);
    assert.equal(out.file, VERIFY_RANGE_FIXTURE_PATH);
    assert.equal(out.range.startLine, 4);
    assert.equal(out.range.endLine, 4);
    assert.equal(out.timedOut, false);
    assert.equal(out.laxPrefixTimedOut, false);
    assert.equal(out.errors, 0);
    assert.equal(out.warnings, 0);
  }
);

test(
  "fstar_verify_range tool fails for TestVerifyRange.fst on range 3:3",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(3, 3);
    assert.equal(out.file, VERIFY_RANGE_FIXTURE_PATH);
    assert.equal(out.range.startLine, 3);
    assert.equal(out.range.endLine, 3);
    assert.equal(out.timedOut, false);
    assert.equal(out.laxPrefixTimedOut, false);
    assert.ok(out.errors > 0 || out.status.includes("failed"));
  }
);

test(
  "fstar_verify_range tool fails for TestVerifyRange.fst on range 4:5",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(4, 5);
    assert.equal(out.file, VERIFY_RANGE_FIXTURE_PATH);
    assert.equal(out.range.startLine, 4);
    assert.equal(out.range.endLine, 5);
    assert.equal(out.timedOut, false);
    assert.equal(out.laxPrefixTimedOut, false);
    assert.ok(out.errors > 0 || out.status.includes("failed"));
  }
);

test("callTool routes file, definition, list_definitions and fstar_verify_range tools", async () => {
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
    async listDefinitions(filePath, timeoutMs) {
      seen.listDefinitions = [filePath, timeoutMs];
      return { ok: "list_definitions" };
    },
    async verifyRange(filePath, startLine, endLine, timeoutMs) {
      seen.range = [filePath, startLine, endLine, timeoutMs];
      return { ok: "range" };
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
  const listOut = await server.callTool("fstar_list_definitions", {
    file_path: "Defs.fst",
    timeout_ms: 654
  });
  const rangeOut = await server.callTool("fstar_verify_range", {
    file_path: "C.fst",
    start_line: 2,
    end_line: 9,
    timeout_ms: 789
  });

  assert.deepEqual(seen.file, ["A.fst", 123]);
  assert.deepEqual(seen.definition, ["B.fst", 7, 1, 456]);
  assert.deepEqual(seen.listDefinitions, ["Defs.fst", 654]);
  assert.deepEqual(seen.range, ["C.fst", 2, 9, 789]);
  assert.deepEqual(fileOut, { ok: "file" });
  assert.deepEqual(defOut, { ok: "definition" });
  assert.deepEqual(listOut, { ok: "list_definitions" });
  assert.deepEqual(rangeOut, { ok: "range" });
});
