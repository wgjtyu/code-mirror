import { insertCodeMirrorConfig } from "./mcp-register-lib.mjs";

function assert(condition, message) {
  if (!condition) {
    console.error("FAIL:", message);
    process.exit(1);
  }
}

const mcpPath = "/home/user/.local/bin/code-mirror-mcp";

// Empty file
const result1 = insertCodeMirrorConfig("", mcpPath);
assert(result1.includes(`"command": ["${mcpPath}"]`), "empty file should add command array");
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
const result2 = insertCodeMirrorConfig(existing, mcpPath);
assert(result2.includes(`// This is a comment`), "should preserve line comment");
assert(result2.includes(`"other-server"`), "should preserve unrelated mcp server");
assert(result2.includes(`"code-mirror"`), "should add code-mirror mcp entry");
assert(result2.includes(`"command": ["${mcpPath}"]`), "should add correct command array");

// Already registered
const result3 = insertCodeMirrorConfig(result2, mcpPath);
assert(result3 === null, "already registered should return null");

// Already registered when command is array (schema-correct)
const existingArray = `{
  "mcp": {
    "code-mirror": {
      "type": "local",
      "command": ["${mcpPath}"]
    }
  }
}
`;
const result3b = insertCodeMirrorConfig(existingArray, mcpPath);
assert(result3b === null, "already registered with array command should return null");

// Top-level mcp is missing
const noMcp = `{
  "theme": "dark"
}
`;
const result4 = insertCodeMirrorConfig(noMcp, mcpPath);
assert(result4.includes(`"mcp"`), "should add mcp block");
assert(result4.includes(`"theme": "dark"`), "should preserve theme");

// Different command path
const differentPath = result2.replace(mcpPath, "/different/path");
const result5 = insertCodeMirrorConfig(differentPath, mcpPath);
assert(result5 && result5.includes(mcpPath), "should update existing code-mirror entry");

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
const result6 = insertCodeMirrorConfig(withComments, mcpPath);
assert(result6.includes("/* block comment */"), "should preserve block comment");
assert(result6.includes("// trailing comment"), "should preserve trailing comment");
assert(result6.includes(`"existing"`), "should preserve existing server");
assert(result6.includes(`"command": ["x"],`), "should preserve existing trailing comma");
assert(result6.includes(`"code-mirror"`), "should add code-mirror entry");

console.log("All JSONC helper tests passed");
