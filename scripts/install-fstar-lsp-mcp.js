"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyInstructionFiles(sourceDir, targetDir) {
  ensureDir(targetDir);
  const files = fs
    .readdirSync(sourceDir)
    .filter((name) => name.endsWith(".instructions.md"))
    .sort();

  if (files.length === 0) {
    throw new Error(`No instruction files found in ${sourceDir}`);
  }

  for (const file of files) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(targetDir, file));
  }
  return files;
}

function updateMcpConfig(mcpConfigPath, serverPath) {
  let config = {};
  if (fs.existsSync(mcpConfigPath)) {
    config = readJson(mcpConfigPath);
  }

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`Invalid JSON object in ${mcpConfigPath}`);
  }

  if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
    config.mcpServers = {};
  }

  config.mcpServers["fstar-lsp"] = {
    type: "local",
    command: "node",
    args: [serverPath],
    env: {},
    tools: ["*"]
  };

  writeJson(mcpConfigPath, config);
}

function main() {
  const projectRoot = path.resolve(__dirname, "..");
  const copilotDir = path.join(os.homedir(), ".copilot");
  const mcpConfigPath = path.join(copilotDir, "mcp-config.json");
  const instructionsSource = path.join(projectRoot, "instructions");
  const instructionsTarget = path.join(copilotDir, "instructions");
  const serverPath = path.join(projectRoot, "main.js");

  if (!fs.existsSync(serverPath)) {
    throw new Error(`MCP entrypoint not found at ${serverPath}`);
  }
  if (!fs.existsSync(instructionsSource)) {
    throw new Error(`Instructions folder not found at ${instructionsSource}`);
  }

  ensureDir(copilotDir);
  updateMcpConfig(mcpConfigPath, serverPath);
  const copied = copyInstructionFiles(instructionsSource, instructionsTarget);

  console.log(`Updated ${mcpConfigPath} with server 'fstar-lsp'.`);
  console.log(`Copied ${copied.length} instruction file(s) to ${instructionsTarget}:`);
  for (const file of copied) {
    console.log(`- ${file}`);
  }
}

main();
