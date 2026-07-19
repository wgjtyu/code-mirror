import { insertCodeMirrorConfig, commandArrayIsOldStandalone, commandArrayMatchesExpected } from "./mcp-register-lib.mjs";

function assert(condition, message) {
  if (!condition) {
    console.error("FAIL:", message);
    process.exit(1);
  }
}

const agentPath = "/home/user/.local/bin/code-mirror-agent";
const expectedCmd = `"command": ["${agentPath}", "mcp"]`;

// Empty file
const result1 = insertCodeMirrorConfig("", agentPath);
assert(result1.includes(expectedCmd), "empty file should add two-item command array");
assert(result1.includes(`"code-mirror"`), "empty file should add code-mirror key");
assert(result1.includes(`"type": "local"`), "should set type local");

// Existing unrelated content with comments
const existing = `{
  // This is a comment
  "provider": {
    "anthropic": { "apiKey": "test" }
  },
  "mcp": {
    "other-server": {
      "type": "local",
      "command": ["other-mcp"]
    }
  }
}
`;
const result2 = insertCodeMirrorConfig(existing, agentPath);
assert(result2.includes(`// This is a comment`), "should preserve line comment");
assert(result2.includes(`"other-server"`), "should preserve unrelated mcp server");
assert(result2.includes(`"code-mirror"`), "should add code-mirror mcp entry");
assert(result2.includes(expectedCmd), "should add correct two-item command array");

// Already registered with new shape
const result3 = insertCodeMirrorConfig(result2, agentPath);
assert(result3 === null, "already registered with [agent, mcp] should be a no-op");

// Top-level mcp is missing
const noMcp = `{
  "theme": "dark"
}
`;
const result4 = insertCodeMirrorConfig(noMcp, agentPath);
assert(result4.includes(`"mcp"`), "should add mcp block");
assert(result4.includes(`"theme": "dark"`), "should preserve theme");
assert(result4.includes(expectedCmd), "should add two-item command array");

// Different agent path triggers rewrite
const differentPath = result2.replace(agentPath, "/different/path/code-mirror-agent");
const result5 = insertCodeMirrorConfig(differentPath, agentPath);
assert(result5 && result5.includes(expectedCmd), "should update existing code-mirror entry when agent path changes");
assert(!result5.includes("/different/path/code-mirror-agent"), "old agent path should be removed");

// Migrates legacy single-element standalone entry
const legacyStandalone = `{
  "mcp": {
    "code-mirror": {
      "type": "local",
      "command": ["/opt/bin/code-mirror-mcp"]
    }
  }
}
`;
const migrated = insertCodeMirrorConfig(legacyStandalone, agentPath);
assert(migrated.includes(expectedCmd), "migrated config should use two-item array");
assert(!migrated.includes("code-mirror-mcp"), "migrated config should drop old standalone path");
assert(insertCodeMirrorConfig(migrated, agentPath) === null, "migrated config should be idempotent");

// Block comments and trailing commas preserved
const withComments = `{
  /* block comment */
  "provider": "anthropic",
  "mcp": {
    "existing": { "type": "local", "command": ["x"], },
  },
  // trailing comment
}
`;
const result6 = insertCodeMirrorConfig(withComments, agentPath);
assert(result6.includes("/* block comment */"), "should preserve block comment");
assert(result6.includes("// trailing comment"), "should preserve trailing comment");
assert(result6.includes(`"existing"`), "should preserve existing server");
assert(result6.includes(`"command": ["x"],`), "should preserve existing trailing comma");
assert(result6.includes(`"code-mirror"`), "should add code-mirror entry");

// Direct checks on shape helpers using synthetic array nodes.
const stub = (items) => ({ __t: "array", __items: items.map((v) => ({ __t: "string", __v: v })) });
assert(commandArrayMatchesExpected(stub([agentPath, "mcp"]), agentPath) === true, "two-item match");
assert(commandArrayMatchesExpected(stub(["/opt/bin/code-mirror-mcp"]), agentPath) === false, "single-item standalone not a match");
assert(commandArrayMatchesExpected(stub([agentPath, "serve"]), agentPath) === false, "wrong argv not a match");
assert(commandArrayMatchesExpected(stub([agentPath, "mcp", "--extra"]), agentPath) === false, "three items not a match");
assert(commandArrayIsOldStandalone(stub(["/opt/bin/code-mirror-mcp"])) === true, "standalone basename detected");
assert(commandArrayIsOldStandalone(stub(["C:\\bin\\code-mirror-mcp.exe"])) === true, "windows .exe detected");
assert(commandArrayIsOldStandalone(stub([agentPath])) === false, "agent single-item not standalone");
assert(commandArrayIsOldStandalone(stub([agentPath, "mcp"])) === false, "new shape not standalone");

console.log("All JSONC helper tests passed");
