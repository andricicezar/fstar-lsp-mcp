"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

function parseArgs(argv) {
  const args = {
    verify: false,
    updateRef: false,
    ref: null
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--verify") {
      args.verify = true;
      continue;
    }
    if (token === "--update-ref") {
      args.updateRef = true;
      continue;
    }
    if (token === "--ref") {
      args.ref = argv[i + 1] || null;
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function run(command, commandArgs, cwd) {
  const result = spawnSync(command, commandArgs, {
    cwd,
    stdio: "inherit",
    env: process.env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed with exit code ${result.status}`);
  }
}

function normalizeVersionSpec(spec) {
  if (typeof spec !== "string" || spec.trim() === "") return null;
  return spec.replace(/^[~^]/, "");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function getEsbuildVersion(repoRoot) {
  const rootLockPath = path.join(repoRoot, "package-lock.json");
  if (fs.existsSync(rootLockPath)) {
    const lock = readJson(rootLockPath);
    const fromPackages = lock?.packages?.["node_modules/esbuild"]?.version;
    if (typeof fromPackages === "string" && fromPackages) return fromPackages;
    const fromDeps = lock?.dependencies?.esbuild?.version;
    if (typeof fromDeps === "string" && fromDeps) return fromDeps;
  }

  const rootPkg = readJson(path.join(repoRoot, "package.json"));
  const spec = rootPkg?.devDependencies?.esbuild;
  const normalized = normalizeVersionSpec(spec);
  if (normalized) return normalized;

  throw new Error("Could not determine upstream esbuild version");
}

function ensureEqual(sourceFile, targetFile) {
  if (!fs.existsSync(targetFile)) {
    throw new Error(`Target file does not exist: ${targetFile}`);
  }
  const source = fs.readFileSync(sourceFile);
  const target = fs.readFileSync(targetFile);
  if (!source.equals(target)) {
    throw new Error(
      `Generated file differs from ${targetFile}. Run: npm run build:fstar-lsp`
    );
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const projectRoot = path.resolve(__dirname, "..");
  const packageJsonPath = path.join(projectRoot, "package.json");
  const packageJson = readJson(packageJsonPath);
  packageJson.config = packageJson.config || {};

  if (args.updateRef) {
    if (!args.ref) {
      throw new Error("Missing --ref for --update-ref");
    }
    packageJson.config.fstarVscodeAssistantRef = args.ref;
    writeJson(packageJsonPath, packageJson);
  }

  const localRepoPath =
    process.env.FSTAR_VSCODE_ASSISTANT_LOCAL_REPO ||
    path.join(os.homedir(), "Work", "projects", "fstar-vscode-assistant");
  const localRepoAvailable = fs.existsSync(path.join(localRepoPath, ".git"));
  const localRefOverride = args.ref || process.env.FSTAR_VSCODE_ASSISTANT_LOCAL_REF || null;
  const useLocalWorkingTree = localRepoAvailable && localRefOverride === null;

  const repoUrl = useLocalWorkingTree
    ? localRepoPath
    : localRepoAvailable
      ? localRepoPath
      : packageJson.config.fstarVscodeAssistantRepo;
  const repoRef = useLocalWorkingTree ? null : localRefOverride || packageJson.config.fstarVscodeAssistantRef;
  const repoDisplayRef = useLocalWorkingTree ? "working-tree" : repoRef;
  const outputFile = packageJson.config.fstarLspOutputFile;
  if (!repoUrl || !outputFile || (!useLocalWorkingTree && !repoRef)) {
    throw new Error("Missing required package.json config (repo/ref/output file)");
  }

  const outputPath = path.join(projectRoot, outputFile);
  const tempDir = useLocalWorkingTree ? null : fs.mkdtempSync(path.join(os.tmpdir(), "fstar-lsp-sync-"));
  const upstreamDir = useLocalWorkingTree ? localRepoPath : path.join(tempDir, "upstream");

  try {
    if (!useLocalWorkingTree) {
      fs.mkdirSync(upstreamDir, { recursive: true });
      run("git", ["init"], upstreamDir);
      run("git", ["remote", "add", "origin", repoUrl], upstreamDir);
      run("git", ["fetch", "--depth", "1", "origin", repoRef], upstreamDir);
      run("git", ["checkout", "--detach", "FETCH_HEAD"], upstreamDir);
    }

    const lspserverDir = path.join(upstreamDir, "lspserver");
    const esbuildVersion = getEsbuildVersion(upstreamDir);

    run("npm", ["ci", "--omit=dev", "--ignore-scripts"], lspserverDir);
    run("npm", ["install", "--omit=dev", "--no-save", `esbuild@${esbuildVersion}`], lspserverDir);
    run("npm", ["run", "compile"], lspserverDir);

    const generatedPath = path.join(lspserverDir, "out", "main.js");
    if (!fs.existsSync(generatedPath)) {
      throw new Error(`Upstream build output not found: ${generatedPath}`);
    }

    if (args.verify) {
      ensureEqual(generatedPath, outputPath);
      console.log("fstar-language-server bundle matches pinned upstream source.");
    } else {
      fs.copyFileSync(generatedPath, outputPath);
      console.log(`Updated ${outputPath} from ${repoUrl}@${repoDisplayRef}`);
    }
  } finally {
    if (!useLocalWorkingTree) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

main();
