const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { FstarToolService, FstarMcpServer } = require("../main.js");
const { FstarIdeClient } = require("../lib/fstar-ide-client.js");
const { FstarDocument } = require("../lib/fstar-document.js");
const { createFstarToolRegistry } = require("../tools.js");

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
  if (typeof client?.close === "function") {
    await client.close();
  }
}

function createDocumentWithFakeIde(filePath, workspaceRoot, ide, verifySettleMs = 0) {
  return FstarDocument.fromFilePath(filePath, workspaceRoot, verifySettleMs, {
    ideProcessFactory: () => ide
  });
}

async function runVerifyRangeToolOnFixture(startLine, endLine, timeoutSeconds = 90) {
  const server = new FstarMcpServer();
  try {
    const args = {
      file_path: VERIFY_RANGE_FIXTURE_PATH,
      start_line: startLine,
      timeout_seconds: timeoutSeconds
    };
    if (endLine != null) args.end_line = endLine;
    return await server.callTool("fstar_verify_range", args);
  } finally {
    await stopLspClient(server.toolService.ide);
  }
}

async function runVerifyDefinitionToolOnFixture(definitionName, timeoutSeconds = 90) {
  const server = new FstarMcpServer();
  try {
    return await server.callTool("fstar_verify_definition", {
      file_path: VERIFY_RANGE_FIXTURE_PATH,
      definition_name: definitionName,
      timeout_seconds: timeoutSeconds
    });
  } finally {
    await stopLspClient(server.toolService.ide);
  }
}

async function runSymbolInfoToolOnFixture(
  definitionName,
  symbolName,
  definitionStartLine = null,
  timeoutSeconds = 90
) {
  const server = new FstarMcpServer();
  try {
    const args = {
      file_path: VERIFY_RANGE_FIXTURE_PATH,
      definition_name: definitionName,
      symbol_name: symbolName,
      timeout_seconds: timeoutSeconds
    };
    if (definitionStartLine != null) args.definition_start_line = definitionStartLine;
    return await server.callTool("fstar_get_symbol_info", args);
  } finally {
    await stopLspClient(server.toolService.ide);
  }
}

test("verifyFile runs make verify from workspace root", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.workspaceRoot = "/tmp/workspace";
  const calls = [];
  client.runMakeVerify = (fileName, timeoutMs) => {
    calls.push([fileName, timeoutMs]);
    return {
      status: 0,
      signal: null,
      stdout: "verified\n",
      stderr: "warning\n"
    };
  };

  const out = await client.verifyFile("/tmp/project/Module.fst", 1234);

  assert.equal(out, "verified\nwarning\n");
  assert.deepEqual(calls, [["Module.fst", 1234]]);
});

test("FstarIdeClient reuses documents per file and evicts the LRU document at 6 files", async () => {
  const originalFromFilePath = FstarDocument.fromFilePath;
  let nextInstanceId = 1;
  const closed = [];

  FstarDocument.fromFilePath = (filePath) => {
    const absPath = path.resolve(filePath);
    const instanceId = nextInstanceId++;
    return {
      documentation: async () => ({ file: absPath, instanceId }),
      close: async () => {
        closed.push(`${absPath}#${instanceId}`);
      }
    };
  };

  try {
    const client = new FstarIdeClient();
    const fileA = "/tmp/A.fst";
    const fileB = "/tmp/B.fst";
    const fileC = "/tmp/C.fst";
    const fileD = "/tmp/D.fst";
    const fileE = "/tmp/E.fst";
    const fileF = "/tmp/F.fst";

    assert.equal((await client.documentation(fileA, "x")).instanceId, 1);
    assert.equal((await client.documentation(fileA, "x")).instanceId, 1);
    assert.equal((await client.documentation(fileB, "x")).instanceId, 2);
    assert.equal((await client.documentation(fileC, "x")).instanceId, 3);
    assert.equal((await client.documentation(fileD, "x")).instanceId, 4);
    assert.equal((await client.documentation(fileE, "x")).instanceId, 5);
    assert.equal((await client.documentation(fileA, "x")).instanceId, 1);
    assert.equal((await client.documentation(fileF, "x")).instanceId, 6);
    assert.deepEqual(closed, [`${path.resolve(fileB)}#2`]);

    assert.equal((await client.documentation(fileB, "x")).instanceId, 7);
    assert.deepEqual(closed, [
      `${path.resolve(fileB)}#2`,
      `${path.resolve(fileC)}#3`
    ]);
  } finally {
    FstarDocument.fromFilePath = originalFromFilePath;
  }
});

test("FstarIdeClient close shuts down all cached documents", async () => {
  const originalFromFilePath = FstarDocument.fromFilePath;
  const closed = [];

  FstarDocument.fromFilePath = (filePath) => {
    const absPath = path.resolve(filePath);
    return {
      documentation: async () => ({ file: absPath }),
      close: async () => {
        closed.push(absPath);
      }
    };
  };

  try {
    const client = new FstarIdeClient();
    await client.documentation("/tmp/A.fst", "x");
    await client.documentation("/tmp/B.fst", "x");
    await client.documentation("/tmp/C.fst", "x");

    await client.close();

    assert.deepEqual(closed.sort(), [
      path.resolve("/tmp/A.fst"),
      path.resolve("/tmp/B.fst"),
      path.resolve("/tmp/C.fst")
    ]);
  } finally {
    FstarDocument.fromFilePath = originalFromFilePath;
  }
});

test("verifyToPosition reloads when dependency changes", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-cache-"));
  const modulePath = path.join(tempRoot, "A.fst");
  const dependencyPath = path.join(tempRoot, "B.fst");
  try {
    fs.writeFileSync(modulePath, "module A\nopen B\nlet x = 0\n", "utf8");
    fs.writeFileSync(dependencyPath, "module B\nlet y = 0\n", "utf8");

    const ideCalls = [];
    const ide = {
      ensureStarted: async () => {},
      request: async (query, args) => {
        ideCalls.push([query, args]);
        if (query === "vfs-add") return { status: "success", response: [] };
        if (query === "segment") {
          return {
            status: "success",
            response: {
              decls: [
                { def_range: { beg: [1, 0], end: [1, 8] } },
                { def_range: { beg: [2, 0], end: [2, 9] } }
              ]
            }
          };
        }
        if (query === "push" || query === "pop") return { status: "success", response: [] };
        throw new Error(`unexpected query: ${query}`);
      }
    };
    const doc = createDocumentWithFakeIde(modulePath, tempRoot, ide, 0);

    await doc.verifyToPosition({ line: 2, character: 0 }, { lax: false, timeoutMs: 5000 });
    assert.equal(ideCalls.filter(([query]) => query === "vfs-add").length, 1);

    await doc.verifyToPosition({ line: 2, character: 0 }, { lax: false, timeoutMs: 5000 });
    assert.equal(ideCalls.filter(([query]) => query === "vfs-add").length, 1);

    fs.writeFileSync(dependencyPath, "module B\nlet y = 1\n", "utf8");

    await doc.verifyToPosition({ line: 2, character: 0 }, { lax: false, timeoutMs: 5000 });
    assert.equal(ideCalls.filter(([query]) => query === "vfs-add").length, 2);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("verifyDefinition delegates to verifyRange scoped to resolved definition", async () => {
  const client = Object.create(FstarToolService.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(10, 0, 20, 0)
  };
  const seen = {};

  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module M\nlet compat_oval_ref = 0\n"
  });
  client.resolveDefinitionByName = async (_filePath, _text, definitionName, definitionStartLine) => {
    seen.resolveByName = [definitionName, definitionStartLine];
    return definition;
  };
  client.verifyRange = async (filePath, startLine, endLine, timeoutMs) => {
    seen.verifyRange = [filePath, startLine, endLine, timeoutMs];
    return {
      firstLine: "verify-range-first-line",
      startLine: 11,
      endLine: 21,
      errors: 1,
      warnings: 1,
      status: ["ok"],
      timedOut: false,
      laxPrefixTimedOut: false,
      verificationMs: 42,
      verificationSeconds: 0.042,
      diagnostics: [
        { severity: "error", line: 15, message: "inside-error" },
        { severity: "warning", line: 21, message: "inside-warning" }
      ]
    };
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", "compat_oval_ref", 5000);

  assert.deepEqual(seen.resolveByName, ["compat_oval_ref", null]);
  assert.deepEqual(seen.verifyRange, ["/tmp/Module.fst", 11, 21, 5000]);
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
  assert.equal(out.firstLine, "verify-range-first-line");
  assert.equal(out.startLine, 11);
  assert.equal(out.endLine, 21);
});

test("verifyDefinition omits laxPrefixTimedOut from output shape", async () => {
  const client = Object.create(FstarToolService.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(4, 0, 9, 0)
  };
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module M\nlet x = 0\n"
  });
  client.resolveDefinitionByName = async () => definition;
  client.verifyRange = async () => {
    return {
      errors: 0,
      warnings: 0,
      status: ["ok"],
      timedOut: false,
      laxPrefixTimedOut: true,
      verificationMs: 1,
      verificationSeconds: 0.001,
      diagnostics: []
    };
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", "compat_oval_ref", 5000);

  assert.equal(out.timedOut, false);
});

test("verifyDefinition marks timedOut when strict phase times out", async () => {
  const client = Object.create(FstarToolService.prototype);
  const definition = {
    name: "let compat_oval_ref",
    kind: null,
    source: "fallback",
    range: range(4, 0, 9, 0)
  };
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module M\nlet x = 0\n"
  });
  client.resolveDefinitionByName = async () => definition;
  client.verifyRange = async () => {
    return {
      errors: 0,
      warnings: 0,
      status: ["started"],
      timedOut: true,
      laxPrefixTimedOut: false,
      verificationMs: 1,
      verificationSeconds: 0.001,
      diagnostics: []
    };
  };

  const out = await client.verifyDefinition("/tmp/Module.fst", "compat_oval_ref", 5000);

  assert.equal(out.timedOut, true);
});

test("outlineFile returns symbols from documentSymbol endpoint", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.outlineFileRaw = async () => ({
    file: "/tmp/Module.fst",
    source: "documentSymbol",
    text: "module Module\nlet a = 1\n",
    outline: [{ name: "Module", range: range(0, 0, 1, 0), children: [{ name: "let a", range: range(1, 0, 1, 9) }] }]
  });

  const out = await client.outlineFile("/tmp/Module.fst", 5000);

  assert.deepEqual(out, { outline: "2-2: let a = 1" });
});

test("outlineFile falls back to Emacs-style outline regex", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.outlineFileRaw = async () => ({
    file: "/tmp/Module.fst",
    source: "emacsOutlineRegex",
    text: "module Module\n\nprivate let rec a = assert True\ntype t = int\n",
    outline: [
      { name: "module Module", range: range(0, 0, 0, 13) },
      { name: "private let rec a = assert True", range: range(2, 0, 2, 31) },
      { name: "type t = int", range: range(3, 0, 3, 12) }
    ]
  });

  const out = await client.outlineFile("/tmp/Module.fst", 5000);

  assert.deepEqual(out, {
    outline: "1-1: module Module\n 3-3: private let rec a = assert True\n 4-4: type t = int"
  });
});

test("outlineFile fallback does not parse comments out (Emacs parity)", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.outlineFileRaw = async () => ({
    file: "/tmp/Module.fst",
    source: "emacsOutlineRegex",
    text: "(*\nlet commented = 0\n*)\nlet real = 1\n",
    outline: [
      { name: "let commented = 0", range: range(1, 0, 1, 17) },
      { name: "let real = 1", range: range(3, 0, 3, 12) }
    ]
  });

  const out = await client.outlineFile("/tmp/Module.fst", 5000);

  assert.deepEqual(out, { outline: "2-2: let commented = 0\n 4-4: let real = 1" });
});

test("documentation returns symbol type using hover", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-doc-"));
  const modulePath = path.join(tempRoot, "Module.fst");
  try {
    fs.writeFileSync(modulePath, "module Module\nlet y = foo 0\n", "utf8");
    const ide = {
      ensureStarted: async () => {},
      request: async (query, args) => {
        if (query === "vfs-add") return { status: "success", response: [] };
        if (query === "segment") {
          return {
            status: "success",
            response: {
              decls: [
                { def_range: { beg: [1, 0], end: [1, 13] } },
                { def_range: { beg: [2, 0], end: [2, 13] } }
              ]
            }
          };
        }
        if (query === "push" || query === "pop") {
          return { status: "success", response: [] };
        }
        if (query === "lookup") {
          assert.deepEqual(args["requested-info"], ["type", "documentation"]);
          return {
            status: "success",
            response: {
              type: "foo:\nint -> Tot int"
            }
          };
        }
        throw new Error(`unexpected query: ${query}`);
      }
    };
    const doc = createDocumentWithFakeIde(modulePath, tempRoot, ide, 0);

    const out = await doc.documentation("foo", 5000);

    assert.deepEqual(out, {
      file: modulePath,
      symbol: "foo",
      line: 2,
      character: 9,
      type: "int -> Tot int"
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("print returns symbol definition body from definition location", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-print-"));
  const modulePath = path.join(tempRoot, "Module.fst");
  const defsPath = path.join(tempRoot, "Defs.fst");
  try {
    fs.writeFileSync(modulePath, "module Module\nlet y = foo 0\n", "utf8");
    fs.writeFileSync(defsPath, "module Defs\nlet foo x =\n  x + 1\nlet bar = 0\n", "utf8");
    const ide = {
      ensureStarted: async () => {},
      request: async (query, args) => {
        if (query === "vfs-add") return { status: "success", response: [] };
        if (query === "segment") {
          return {
            status: "success",
            response: {
              decls: [
                { def_range: { beg: [1, 0], end: [1, 13] } },
                { def_range: { beg: [2, 0], end: [2, 13] } }
              ]
            }
          };
        }
        if (query === "push" || query === "pop") {
          return { status: "success", response: [] };
        }
        if (query === "lookup") {
          assert.deepEqual(args["requested-info"], ["defined-at"]);
          return {
            status: "success",
            response: {
              "defined-at": {
                fname: defsPath,
                beg: [2, 0],
                end: [2, 3]
              }
            }
          };
        }
        throw new Error(`unexpected query: ${query}`);
      }
    };
    const doc = createDocumentWithFakeIde(modulePath, tempRoot, ide, 0);

    const out = await doc.print("foo", 5000);

    assert.deepEqual(out, {
      file: modulePath,
      symbol: "foo",
      definitionFile: defsPath,
      startLine: 2,
      endLine: 3,
      body: "let foo x =\n  x + 1"
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("getSymbolInfo finds symbol in named definition and returns hover plus declaration location", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module Module\nlet foo x =\n  let y = x + 1\n  y\nlet bar = foo 1\n"
  });
  const seen = [];
  client.request = async (method, params) => {
    seen.push({ method, params });
    if (method === "textDocument/documentSymbol") {
      return [
        { name: "foo", kind: 12, range: range(1, 0, 3, 3) },
        { name: "bar", kind: 12, range: range(4, 0, 4, 15) }
      ];
    }
    throw new Error(`unexpected method: ${method}`);
  };
  client.documentation = async () => ({
    line: 3,
    character: 7,
    hover: { contents: { kind: "plaintext", value: "y: int" } }
  });
  client.print = async () => ({
    definitionFile: "/tmp/Lib.fst",
    startLine: 21
  });

  const out = await client.getSymbolInfo("/tmp/Module.fst", "foo", "y", null, 5000);

  assert.equal(out.file, "/tmp/Module.fst");
  assert.equal(out.line, 3);
  assert.equal(out.character, 7);
  assert.equal(out.definition.name, "foo");
  assert.equal(out.definition.startLine, 2);
  assert.deepEqual(out.hover, { contents: { kind: "plaintext", value: "y: int" } });
  assert.deepEqual(out.symbolDefinition, { file: "/tmp/Lib.fst", line: 21 });
  assert.deepEqual(
    seen.map((entry) => entry.method),
    ["textDocument/documentSymbol"]
  );
});

test("getSymbolInfo falls back to text definitions and honors definition_start_line", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module Module\nlet alpha = foo\nlet beta = foo\n"
  });
  client.request = async (method) => {
    if (method === "textDocument/documentSymbol") {
      throw new Error("documentSymbol unavailable");
    }
    throw new Error(`unexpected method: ${method}`);
  };
  client.documentation = async () => ({
    line: 3,
    character: 12,
    hover: { contents: "foo: int" }
  });
  client.print = async () => ({
    definitionFile: "/tmp/Defs.fst",
    startLine: 11
  });

  const out = await client.getSymbolInfo("/tmp/Module.fst", "let beta = foo", "foo", 3, 5000);

  assert.equal(out.line, 3);
  assert.equal(out.character, 12);
  assert.equal(out.definition.startLine, 3);
  assert.equal(out.definition.resolver, "fallback");
  assert.deepEqual(out.symbolDefinition, { file: "/tmp/Defs.fst", line: 11 });
});

test("getSymbolInfo probes inside qualified symbol to retrieve hover", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "module Module\nlet y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))\n"
  });
  const hoverColumns = [];
  client.request = async (method, params) => {
    if (method === "textDocument/documentSymbol") {
      return [{ name: "y", kind: 12, range: range(1, 0, 1, 62) }];
    }
    throw new Error(`unexpected method: ${method}`);
  };
  client.documentation = async (_filePath, _symbolName, _timeoutMs, options) => {
    hoverColumns.push((options?.position?.character ?? 0) + 1);
    return {
      line: 2,
      character: 21,
      hover: { contents: { kind: "plaintext", value: "Set.equal: ..." } }
    };
  };
  client.print = async () => ({
    definitionFile: "/tmp/FStar.Set.fsti",
    startLine: 24
  });

  const out = await client.getSymbolInfo("/tmp/Module.fst", "y", "Set.equal", 2, 5000);

  assert.equal(out.line, 2);
  assert.equal(out.character, 21);
  assert.deepEqual(out.hover, { contents: { kind: "plaintext", value: "Set.equal: ..." } });
  assert.deepEqual(out.symbolDefinition, { file: "/tmp/FStar.Set.fsti", line: 24 });
  assert.ok(hoverColumns.length > 0);
});

test(
  "fstar_get_symbol_info returns hover/type for Set.equal in definition y",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runSymbolInfoToolOnFixture("y", "Set.equal", 4);
    assert.equal(out.file, VERIFY_RANGE_FIXTURE_PATH);
    assert.equal(out.symbol, "Set.equal");
    assert.equal(out.definition.name, "y");
    assert.equal(out.definition.startLine, 4);
    assert.equal(out.line, 4);
    assert.ok(out.character >= 17);
    assert.notEqual(out.hover, null);
  }
);

test("verifyRange laxes to start line and verifies through end line", async () => {
  const client = Object.create(FstarToolService.prototype);
  const verificationSummary = {
    diagnostics: [
      diag(1, 3, 2, "inside-error"),
      diag(2, 4, 1, "inside-warning")
    ],
    statusKinds: ["ok"]
  };
  const calls = [];

  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "line1\nline2\nline3\nline4\nline5"
  });
  client.verifyToPosition = async (_filePath, position, lax) => {
    calls.push({ position, lax });
    return "ok";
  };
  client.summarizeVerificationRange = () => verificationSummary;

  const out = await client.verifyRange("/tmp/Module.fst", 3, 5, 5000);

  assert.deepEqual(calls, [
    { position: { line: 2, character: 0 }, lax: true },
    { position: { line: 4, character: 5 }, lax: false }
  ]);
  assert.equal(out.firstLine, "line3");
  assert.equal(out.startLine, 3);
  assert.equal(out.endLine, 5);
  assert.equal(out.errors, 1);
  assert.equal(out.warnings, 1);
  assert.deepEqual(out.status, ["ok"]);
  assert.deepEqual(
    out.diagnostics.map((d) => d.message),
    ["inside-error", "inside-warning"]
  );
});

test("verifyRange validates line bounds", async () => {
  const client = Object.create(FstarToolService.prototype);
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "line1\nline2"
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

test("verifyRange defaults end_line to end of file when omitted", async () => {
  const client = Object.create(FstarToolService.prototype);
  const calls = [];
  client.readDocumentText = () => ({
    absPath: "/tmp/Module.fst",
    text: "line1\nline2\nline3"
  });
  client.verifyToPosition = async (_filePath, position, lax) => {
    calls.push({ position, lax });
    return "ok";
  };
  client.summarizeVerificationRange = () => ({ diagnostics: [], statusKinds: [] });

  const out = await client.verifyRange("/tmp/Module.fst", 2, undefined, 5000);

  assert.deepEqual(calls, [
    { position: { line: 1, character: 0 }, lax: true },
    { position: { line: 2, character: 5 }, lax: false }
  ]);
  assert.equal(out.firstLine, "line2");
  assert.equal(out.startLine, 2);
  assert.equal(out.endLine, 3);
});

test("verifyToPosition interleaves lax then strict by retracting lax frames", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-verify-"));
  const modulePath = path.join(tempRoot, "Module.fst");
  try {
    fs.writeFileSync(modulePath, "module M\nlet a = 0\nlet b = 1\n", "utf8");
    const calls = [];
    const ide = {
      ensureStarted: async () => {},
      request: async (query, args) => {
        calls.push([query, args]);
        if (query === "vfs-add") return { status: "success", response: [] };
        if (query === "segment") {
          return {
            status: "success",
            response: {
              decls: [
                { def_range: { beg: [1, 0], end: [1, 8] } },
                { def_range: { beg: [2, 0], end: [2, 9] } },
                { def_range: { beg: [3, 0], end: [3, 9] } }
              ]
            }
          };
        }
        return { status: "success", response: [] };
      }
    };
    const doc = createDocumentWithFakeIde(modulePath, tempRoot, ide, 0);

    await doc.verifyToPosition({ line: 2, character: 0 }, { lax: true, timeoutMs: 1 });
    await doc.verifyToPosition({ line: 2, character: 1 }, { lax: false, timeoutMs: 1 });

    const pushKinds = calls
      .filter(([query]) => query === "push")
      .map(([, args]) => args.kind);
    const popCount = calls.filter(([query]) => query === "pop").length;

    assert.deepEqual(pushKinds, ["lax", "lax", "full"]);
    assert.equal(popCount, 0);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("verifyToPosition retracts from invalidated position and re-pushes suffix", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-invalidate-"));
  const modulePath = path.join(tempRoot, "Module.fst");
  try {
    fs.writeFileSync(modulePath, "module M\nlet a = 0\nlet b = 1\n", "utf8");
    const calls = [];
    const ide = {
      ensureStarted: async () => {},
      request: async (query, args) => {
        calls.push([query, args]);
        if (query === "vfs-add") return { status: "success", response: [] };
        if (query === "segment") {
          return {
            status: "success",
            response: {
              decls: [
                { def_range: { beg: [1, 0], end: [1, 8] } },
                { def_range: { beg: [2, 0], end: [2, 9] } },
                { def_range: { beg: [3, 0], end: [3, 9] } }
              ]
            }
          };
        }
        return { status: "success", response: [] };
      }
    };
    const doc = createDocumentWithFakeIde(modulePath, tempRoot, ide, 0);

    await doc.verifyToPosition({ line: 2, character: 1 }, { lax: false, timeoutMs: 1 });
    calls.length = 0;
    fs.writeFileSync(modulePath, "module M\nlet a = 2\nlet b = 1\n", "utf8");

    await doc.verifyToPosition({ line: 2, character: 1 }, { lax: false, timeoutMs: 1 });
    const reloadCalls = calls.slice();
    calls.length = 0;
    await doc.verifyToPosition({ line: 2, character: 1 }, { lax: false, timeoutMs: 1 });

    const popCount = reloadCalls.filter(([query]) => query === "pop").length;
    const pushCount = reloadCalls.filter(([query]) => query === "push").length;
    const repeatedTransitionCount = calls.filter(([query]) => query === "push" || query === "pop").length;

    assert.equal(popCount, 2);
    assert.equal(pushCount, 2);
    assert.equal(repeatedTransitionCount, 0);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test(
  "fstar_verify_range tool succeeds for TestVerifyRange.fst on range 4:4",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(4, 4);
    // assert.equal(out.firstLine, "let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))");
    assert.equal(out.startLine, 4);
    assert.equal(out.endLine, 4);
    assert.equal(out.timedOut, false);
    assert.equal(out.errors, 0);
    assert.equal(out.warnings, 0);
    assert.ok(out.status.includes("ok"));
    assert.ok(!out.status.includes("failed"));
  }
);

test(
  "fstar_verify_range tool fails for TestVerifyRange.fst on range 3:3",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(3, 3);
    assert.equal(out.firstLine, "let _ = assert False");
    assert.equal(out.startLine, 3);
    assert.equal(out.endLine, 3);
    assert.equal(out.timedOut, false);
    assert.ok(out.errors > 0 || out.status.includes("failed"));
  }
);

test(
  "fstar_verify_range tool fails for TestVerifyRange.fst on range 4:5",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(4, 5);
    // assert.equal(out.firstLine, "let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))");
    assert.equal(out.startLine, 4);
    assert.equal(out.endLine, 5);
    assert.equal(out.timedOut, false);
    assert.ok(out.errors > 0 || out.status.includes("failed"));
  }
);

test(
  "fstar_verify_definition tool succeeds for TestVerifyRange.fst definition y",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyDefinitionToolOnFixture("y");
    // assert.equal(out.firstLine, "let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))");
    assert.equal(out.startLine, 4);
    assert.equal(out.endLine, 4);
    assert.equal(out.timedOut, false);
    assert.equal(out.errors, 0);
    assert.equal(out.warnings, 0);
    assert.ok(out.status.includes("ok"));
    assert.ok(!out.status.includes("failed"));
  }
);

test(
  "fstar_verify_definition tool succeeds for TestVerifyRange.fst definition z",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyDefinitionToolOnFixture("z");
    assert.equal(out.firstLine, "let z () =");
    assert.equal(out.startLine, 8);
    assert.equal(out.endLine, 9);
    assert.equal(out.timedOut, false);
    assert.equal(out.errors, 0);
    assert.equal(out.warnings, 0);
  }
);

test(
  "fstar_verify_definition tool succeeds for y after verifying z first",
  { skip: !HAS_FSTAR_EXE, timeout: 240000 },
  async () => {
    const server = new FstarMcpServer();
    try {
      const zOut = await server.callTool("fstar_verify_definition", {
        file_path: VERIFY_RANGE_FIXTURE_PATH,
        definition_name: "z",
        timeout_seconds: 90
      });
      assert.equal(zOut.firstLine, "let z () =");
      assert.equal(zOut.startLine, 8);
      assert.equal(zOut.endLine, 9);
      assert.equal(zOut.errors, 0);
      assert.equal(zOut.warnings, 0);
      assert.ok(zOut.status.includes("ok"));
      assert.ok(!zOut.status.includes("failed"));

      const yOut = await server.callTool("fstar_verify_definition", {
        file_path: VERIFY_RANGE_FIXTURE_PATH,
        definition_name: "y",
        timeout_seconds: 90
      });
      // assert.equal(yOut.firstLine, "let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))");
      assert.equal(yOut.startLine, 4);
      assert.equal(yOut.endLine, 4);
      assert.equal(yOut.errors, 0);
      assert.equal(yOut.warnings, 0);
      assert.ok(yOut.status.includes("ok"));
      assert.ok(!yOut.status.includes("failed"));
    } finally {
      await stopLspClient(server.toolService.ide);
    }
  }
);

test(
  "fstar_verify_range 3:3 fails after verifying definition y first",
  { skip: !HAS_FSTAR_EXE, timeout: 240000 },
  async () => {
    const server = new FstarMcpServer();
    try {
      const yOut = await server.callTool("fstar_verify_definition", {
        file_path: VERIFY_RANGE_FIXTURE_PATH,
        definition_name: "y",
        timeout_seconds: 90
      });
      // assert.equal(yOut.firstLine, "let y = assert (Set.equal (Set.singleton 0) (Set.singleton 0))");
      assert.equal(yOut.startLine, 4);
      assert.equal(yOut.endLine, 4);
      assert.equal(yOut.errors, 0);
      assert.equal(yOut.warnings, 0);
      assert.ok(yOut.status.includes("ok"));
      assert.ok(!yOut.status.includes("failed"));

      const rangeOut = await server.callTool("fstar_verify_range", {
        file_path: VERIFY_RANGE_FIXTURE_PATH,
        start_line: 3,
        end_line: 3,
        timeout_seconds: 90
      });
      assert.equal(rangeOut.firstLine, "let _ = assert False");
      assert.equal(rangeOut.startLine, 3);
      assert.equal(rangeOut.endLine, 3);
      assert.equal(rangeOut.timedOut, false);
      assert.ok(rangeOut.errors > 0 || rangeOut.status.includes("failed"));
    } finally {
      await stopLspClient(server.toolService.ide);
    }
  }
);

test(
  "callTool routes file, definition, outline, symbol_info and fstar_verify_range tools",
  async () => {
    const server = Object.create(FstarMcpServer.prototype);
    const seen = {};
    server.toolService = {
      async verifyFile(filePath, timeoutMs) {
        seen.file = [filePath, timeoutMs];
        return { ok: "file" };
      },
      async verifyDefinition(filePath, definitionName, timeoutMs) {
        seen.definition = [filePath, definitionName, timeoutMs];
        return { ok: "definition" };
      },
      async outlineFile(filePath, timeoutMs) {
        seen.outline = [filePath, timeoutMs];
        return { ok: "outline" };
      },
      async verifyRange(filePath, startLine, endLine, timeoutMs) {
        seen.rangeCalls = seen.rangeCalls || [];
        seen.rangeCalls.push([filePath, startLine, endLine, timeoutMs]);
        return { ok: "range" };
      },
      async getSymbolInfo(filePath, definitionName, symbolName, definitionStartLine, timeoutMs) {
        seen.symbolInfo = [filePath, definitionName, symbolName, definitionStartLine, timeoutMs];
        return { ok: "symbol_info" };
      }
    };
    server.toolRegistry = createFstarToolRegistry(server.toolService);
    server.tools = server.toolRegistry.tools;

    const fileOut = await server.callTool("fstar_verify_file", {
      file_path: "A.fst",
      timeout_seconds: 123
    });
    const defOut = await server.callTool("fstar_verify_definition", {
      file_path: "B.fst",
      definition_name: "let foo",
      timeout_seconds: 456
    });
    const outlineOut = await server.callTool("fstar_outline_file", {
      file_path: "Outline.fst",
      timeout_seconds: 321
    });
    const rangeOut = await server.callTool("fstar_verify_range", {
      file_path: "C.fst",
      start_line: 2,
      end_line: 9,
      timeout_seconds: 789
    });
    const rangeToEofOut = await server.callTool("fstar_verify_range", {
      file_path: "E.fst",
      start_line: 5,
      timeout_seconds: 654
    });
    const symbolInfoOut = await server.callTool("fstar_get_symbol_info", {
      file_path: "D.fst",
      definition_name: "let foo",
      symbol_name: "bar",
      definition_start_line: 10,
      timeout_seconds: 987
    });

    assert.deepEqual(seen.file, ["A.fst", 123000]);
    assert.deepEqual(seen.definition, ["B.fst", "let foo", 456000]);
    assert.deepEqual(seen.outline, ["Outline.fst", 321000]);
    assert.deepEqual(seen.rangeCalls, [
      ["C.fst", 2, 9, 789000],
      ["E.fst", 5, undefined, 654000]
    ]);
    assert.deepEqual(seen.symbolInfo, ["D.fst", "let foo", "bar", 10, 987000]);
    assert.deepEqual(fileOut, { ok: "file" });
    assert.deepEqual(defOut, { ok: "definition" });
    assert.deepEqual(outlineOut, { ok: "outline" });
    assert.deepEqual(rangeOut, { ok: "range" });
    assert.deepEqual(rangeToEofOut, { ok: "range" });
    assert.deepEqual(symbolInfoOut, { ok: "symbol_info" });
  }
);
