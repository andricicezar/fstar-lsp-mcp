const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

function findFstarServerScript(dir) {
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => /^fstar-language-server-.*\.js$/.test(name))
    .sort();
  if (candidates.length === 0) {
    throw new Error(`No fstar-language-server-*.js found in ${dir}`);
  }
  return path.join(dir, candidates[candidates.length - 1]);
}

const lspDir = path.dirname(__filename);
const serverScript = findFstarServerScript(lspDir);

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
  process.stderr.write(`fstar_lsp_driver: ${String(err)}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
