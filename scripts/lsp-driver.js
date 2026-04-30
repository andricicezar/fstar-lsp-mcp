const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

function findLspServerScript(dir) {
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => /^language-server-.*\.js$/.test(name))
    .sort();
  if (candidates.length === 0) {
    throw new Error(`No language-server-*.js found in ${dir}`);
  }
  return path.join(dir, candidates[candidates.length - 1]);
}

const lspDir = path.dirname(__filename);
const localAssistantRoot =
  process.env.FSTAR_VSCODE_ASSISTANT_ROOT ||
  path.join(os.homedir(), "Work", "projects", "fstar-vscode-assistant");
const localAssistantScript = path.join(localAssistantRoot, "lspserver", "out", "main.js");
const serverScript =
  process.env.FSTAR_VSCODE_ASSISTANT_LSP ||
  (fs.existsSync(localAssistantScript) ? localAssistantScript : findLspServerScript(lspDir));
if (process.env.FSTAR_LSP_DRIVER_DEBUG) {
  process.stderr.write(`lsp-driver serverScript=${serverScript}\n`);
}

const child = spawn(process.execPath, [serverScript, "--stdio"], {
  stdio: ["pipe", "pipe", "pipe"]
});

process.stdin.on("data", (chunk) => {
  if (!child.killed) child.stdin.write(chunk);
});
process.stdin.on("end", () => {
  child.stdin.end();
});

child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
});
child.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

child.on("error", (err) => {
  process.stderr.write(`lsp-driver: ${String(err)}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
