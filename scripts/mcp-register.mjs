#!/usr/bin/env node
// Idempotently registers the code-mirror stdio MCP server in opencode.jsonc.
// The MCP server is launched via `code-mirror-agent mcp`; this helper writes
// the two-element command array [agentPath, "mcp"] into `mcp.code-mirror`,
// preserving comments, formatting, trailing commas, and unrelated JSONC text.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { insertCodeMirrorConfig } from "./mcp-register-lib.mjs";

function configPath() {
  if (process.env.OPENCODE_CONFIG) return process.env.OPENCODE_CONFIG;
  return path.join(os.homedir(), ".config", "opencode", "opencode.jsonc");
}

function agentExecutablePath() {
  if (process.env.CODE_MIRROR_AGENT_PATH) return process.env.CODE_MIRROR_AGENT_PATH;
  // Default to a sibling install of the agent binary next to this script.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "dist", "code-mirror-agent");
}

function main() {
  const cfgPath = configPath();
  const agentPath = agentExecutablePath();
  let text = "";
  if (fs.existsSync(cfgPath)) {
    text = fs.readFileSync(cfgPath, "utf8");
  } else {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  }
  const updated = insertCodeMirrorConfig(text, agentPath);
  if (updated === null) {
    console.log("code-mirror MCP already registered via", agentPath, "mcp");
    return;
  }
  fs.writeFileSync(cfgPath, updated, { mode: 0o600 });
  console.log("Registered code-mirror MCP server in", cfgPath, "->", agentPath, "mcp");
}

main();
