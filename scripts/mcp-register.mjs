#!/usr/bin/env node
// Idempotently registers the code-mirror stdio MCP server in opencode.jsonc.
// Only mutates the `mcp.code-mirror` block, preserving comments, formatting,
// trailing commas, and unrelated JSONC text.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { insertCodeMirrorConfig } from "./mcp-register-lib.mjs";

function configPath() {
  if (process.env.OPENCODE_CONFIG) return process.env.OPENCODE_CONFIG;
  return path.join(os.homedir(), ".config", "opencode", "opencode.jsonc");
}

function mcpServerPath() {
  if (process.env.CODE_MIRROR_MCP_PATH) return process.env.CODE_MIRROR_MCP_PATH;
  return path.join(os.homedir(), ".local", "bin", "code-mirror-mcp");
}

function main() {
  const cfgPath = configPath();
  const mcpPath = mcpServerPath();
  let text = "";
  if (fs.existsSync(cfgPath)) {
    text = fs.readFileSync(cfgPath, "utf8");
  } else {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  }
  const updated = insertCodeMirrorConfig(text, mcpPath);
  if (updated === null) {
    console.log("code-mirror MCP already registered at", mcpPath);
    return;
  }
  fs.writeFileSync(cfgPath, updated, { mode: 0o600 });
  console.log("Registered code-mirror MCP server in", cfgPath);
}

main();
