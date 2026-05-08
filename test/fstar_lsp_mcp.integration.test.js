const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { FstarMcpServer } = require("../main.js");

const VERIFY_RANGE_FIXTURE_PATH = path.resolve(__dirname, "TestVerifyRange.fst");
const HAS_FSTAR_EXE = !spawnSync("fstar.exe", ["--version"], { stdio: "ignore" }).error;

async function stopLspClient(client) {
  if (typeof client?.close === "function") {
    await client.close();
  }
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

test(
  "fstar_verify_range tool succeeds for TestVerifyRange.fst on range 4:4",
  { skip: !HAS_FSTAR_EXE, timeout: 180000 },
  async () => {
    const out = await runVerifyRangeToolOnFixture(4, 4);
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
  "fstar_verify_definition reloads edited file contents from disk",
  { skip: !HAS_FSTAR_EXE, timeout: 240000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-sync-"));
    const modulePath = path.join(tempRoot, "A.fst");
    const originalExists = fs.existsSync(modulePath);
    const originalContents = originalExists ? fs.readFileSync(modulePath, "utf8") : null;
    const failingContents = "module A\n\nlet f = assert False\n";
    const fixedContents = "module A\n\nlet f = ()\n";
    const server = new FstarMcpServer();

    try {
      fs.writeFileSync(modulePath, failingContents, "utf8");

      const failingOut = await server.callTool("fstar_verify_definition", {
        file_path: modulePath,
        definition_name: "f",
        timeout_seconds: 90
      });
      assert.equal(failingOut.timedOut, false);
      assert.match(String(failingOut.firstLine || ""), /let f/);
      assert.ok(failingOut.errors > 0 || failingOut.status.includes("failed"));

      fs.writeFileSync(modulePath, fixedContents, "utf8");

      const fixedOut = await server.callTool("fstar_verify_definition", {
        file_path: modulePath,
        definition_name: "f",
        timeout_seconds: 90
      });
      assert.equal(fixedOut.timedOut, false);
      assert.match(String(fixedOut.firstLine || ""), /let f/);
      assert.equal(fixedOut.errors, 0);
      assert.equal(fixedOut.warnings, 0);
      assert.ok(fixedOut.status.includes("ok"));
      assert.ok(!fixedOut.status.includes("failed"));
    } finally {
      await stopLspClient(server.toolService.ide);
      if (originalExists) {
        fs.writeFileSync(modulePath, originalContents, "utf8");
      } else {
        fs.rmSync(modulePath, { force: true });
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
);

test(
  "fstar_verify_definition reloads edited scoped definition while earlier failing code remains",
  { skip: !HAS_FSTAR_EXE, timeout: 240000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-scoped-sync-"));
    const modulePath = path.join(tempRoot, "A.fst");
    const originalExists = fs.existsSync(modulePath);
    const originalContents = originalExists ? fs.readFileSync(modulePath, "utf8") : null;
    const failingContents = "module A\nlet _ = assert False\nlet f = assert False\n";
    const fixedContents = "module A\nlet _ = assert False\nlet f = ()\n";
    const server = new FstarMcpServer();

    try {
      fs.writeFileSync(modulePath, failingContents, "utf8");

      const failingOut = await server.callTool("fstar_verify_definition", {
        file_path: modulePath,
        definition_name: "f",
        timeout_seconds: 90
      });
      assert.equal(failingOut.timedOut, false);
      assert.equal(failingOut.firstLine, "let f = assert False");
      assert.ok(failingOut.errors > 0 || failingOut.status.includes("failed"));

      fs.writeFileSync(modulePath, fixedContents, "utf8");

      const fixedOut = await server.callTool("fstar_verify_definition", {
        file_path: modulePath,
        definition_name: "f",
        timeout_seconds: 90
      });
      assert.equal(fixedOut.timedOut, false);
      assert.equal(fixedOut.firstLine, "let f = ()");
      assert.equal(fixedOut.errors, 0);
      assert.equal(fixedOut.warnings, 0);
      assert.ok(fixedOut.status.includes("ok"));
      assert.ok(!fixedOut.status.includes("failed"));
    } finally {
      await stopLspClient(server.toolService.ide);
      if (originalExists) {
        fs.writeFileSync(modulePath, originalContents, "utf8");
      } else {
        fs.rmSync(modulePath, { force: true });
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
);

test(
  "fstar_verify_definition reloads when imported dependency changes on disk",
  { skip: !HAS_FSTAR_EXE, timeout: 240000 },
  async () => {
    const moduleAPath = path.resolve("A.fst");
    const moduleBPath = path.resolve("B.fst");
    const originalAExists = fs.existsSync(moduleAPath);
    const originalBExists = fs.existsSync(moduleBPath);
    const originalAContents = originalAExists ? fs.readFileSync(moduleAPath, "utf8") : null;
    const originalBContents = originalBExists ? fs.readFileSync(moduleBPath, "utf8") : null;
    const failingA = "module A\n\nlet f (x:unit{False}) = ()\n";
    const fixedA = "module A\n\nlet f () = ()\n";
    const moduleB = "module B\n\nlet g = A.f ()\n";
    const server = new FstarMcpServer();

    try {
      fs.writeFileSync(moduleAPath, failingA, "utf8");
      fs.writeFileSync(moduleBPath, moduleB, "utf8");

      const failingOut = await server.callTool("fstar_verify_definition", {
        file_path: moduleBPath,
        definition_name: "g",
        timeout_seconds: 90
      });
      assert.equal(failingOut.timedOut, false);
      assert.equal(failingOut.firstLine, "let g = A.f ()");
      assert.ok(failingOut.errors > 0 || failingOut.status.includes("failed"));

      fs.writeFileSync(moduleAPath, fixedA, "utf8");

      const fixedOut = await server.callTool("fstar_verify_definition", {
        file_path: moduleBPath,
        definition_name: "g",
        timeout_seconds: 90
      });
      assert.equal(fixedOut.timedOut, false);
      assert.equal(fixedOut.firstLine, "let g = A.f ()");
      assert.equal(fixedOut.errors, 0);
      assert.equal(fixedOut.warnings, 0);
      assert.ok(fixedOut.status.includes("ok"));
      assert.ok(!fixedOut.status.includes("failed"));
    } finally {
      await stopLspClient(server.toolService.ide);
      if (originalAExists) {
        fs.writeFileSync(moduleAPath, originalAContents, "utf8");
      } else {
        fs.rmSync(moduleAPath, { force: true });
      }
      if (originalBExists) {
        fs.writeFileSync(moduleBPath, originalBContents, "utf8");
      } else {
        fs.rmSync(moduleBPath, { force: true });
      }
    }
  }
);
