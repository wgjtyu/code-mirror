// Reusable functions for the MCP registration helper.
// Writes the two-item command array [agentPath, "mcp"] that tells OpenCode
// to launch the stdio MCP server via the single code-mirror-agent binary.
export function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      let j = i;
      while (j < text.length && /\s/.test(text[j])) j++;
      tokens.push({ type: "ws", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      let j = i + 2;
      while (j < text.length && text[j] !== "\n") j++;
      tokens.push({ type: "lineComment", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      let j = i + 2;
      while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++;
      j = Math.min(j + 2, text.length);
      tokens.push({ type: "blockComment", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === '"') { j++; break; }
        j++;
      }
      tokens.push({ type: "string", value: text.slice(i, j) });
      i = j;
      continue;
    }
    if ("{}[]:,".includes(ch)) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && !/\s/.test(text[j]) && !"{}[]:,\"/".includes(text[j])) j++;
    tokens.push({ type: "word", value: text.slice(i, j) });
    i = j;
  }
  return tokens;
}

export function parseStringValue(token) {
  return JSON.parse(token.value);
}

function parseLoose(tokens) {
  let pos = 0;
  function peek() { return tokens[pos]; }
  function skipWs() { while (pos < tokens.length && (tokens[pos].type === "ws" || tokens[pos].type === "lineComment" || tokens[pos].type === "blockComment")) pos++; }
  function accept(t, v) { skipWs(); if (pos < tokens.length && tokens[pos].type === t && (v === undefined || tokens[pos].value === v)) { pos++; return true; } return false; }

  function parseValue() {
    skipWs();
    const t = peek();
    if (!t) return null;
    if (t.type === "string") { pos++; return { __t: "string", __v: parseStringValue(t), __tok: t }; }
    if (t.type === "punct" && t.value === "{") return parseObject();
    if (t.type === "punct" && t.value === "[") return parseArray();
    if (t.type === "word") { pos++; return { __t: "word", __v: t.value, __tok: t }; }
    pos++;
    return { __t: "unknown", __v: t.value, __tok: t };
  }

  function parseObject() {
    const start = pos;
    pos++;
    const obj = { __t: "object", __start: start, __props: [], __end: -1 };
    skipWs();
    while (pos < tokens.length) {
      if (accept("punct", "}")) { obj.__end = pos; return obj; }
      const keyStart = pos;
      skipWs();
      const keyTok = peek();
      if (!keyTok || (keyTok.type !== "string" && keyTok.type !== "word")) break;
      pos++;
      skipWs();
      if (!accept("punct", ":")) break;
      const val = parseValue();
      const key = keyTok.type === "string" ? parseStringValue(keyTok) : keyTok.value;
      obj.__props.push({ key, value: val, keyStart, valueEnd: pos });
      skipWs();
      accept("punct", ",");
      skipWs();
    }
    obj.__end = pos;
    return obj;
  }

  function parseArray() {
    pos++;
    const arr = { __t: "array", __items: [] };
    skipWs();
    while (pos < tokens.length) {
      if (accept("punct", "]")) return arr;
      arr.__items.push(parseValue());
      skipWs();
      accept("punct", ",");
      skipWs();
    }
    return arr;
  }

  const val = parseValue();
  return { ast: val, tokens, pos };
}

export function serializeTokens(tokens) {
  return tokens.map(t => t.value).join("");
}

function buildMCPBlock(agentPath) {
  return [
    { type: "ws", value: "\n    " },
    { type: "string", value: JSON.stringify("code-mirror") },
    { type: "punct", value: ":" },
    { type: "ws", value: " " },
    { type: "punct", value: "{" },
    { type: "ws", value: "\n      " },
    { type: "string", value: JSON.stringify("type") },
    { type: "punct", value: ":" },
    { type: "ws", value: " " },
    { type: "string", value: JSON.stringify("local") },
    { type: "punct", value: "," },
    { type: "ws", value: "\n      " },
    { type: "string", value: JSON.stringify("command") },
    { type: "punct", value: ":" },
    { type: "ws", value: " " },
    { type: "punct", value: "[" },
    { type: "string", value: JSON.stringify(agentPath) },
    { type: "punct", value: "," },
    { type: "ws", value: " " },
    { type: "string", value: JSON.stringify("mcp") },
    { type: "punct", value: "]" },
    { type: "ws", value: "\n    " },
    { type: "punct", value: "}" },
    { type: "ws", value: "\n  " },
  ];
}

function significantItems(value) {
  if (!value || !Array.isArray(value.__items)) return [];
  return value.__items.filter((item) => item && item.__t !== "ws" && item.__t !== "lineComment" && item.__t !== "blockComment");
}

function lastPathSegment(p) {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx < 0 ? p : p.slice(idx + 1);
}

// commandArrayMatchesExpected returns true when the command array is exactly
// the two-element [agentPath, "mcp"] shape.
function commandArrayMatchesExpected(value, agentPath) {
  if (!value || value.__t !== "array") return false;
  const items = significantItems(value);
  if (items.length !== 2) return false;
  const [first, second] = items;
  return first && first.__t === "string" && first.__v === agentPath &&
    second && second.__t === "string" && second.__v === "mcp";
}

// commandArrayIsOldStandalone detects the legacy single-element
// [".../code-mirror-mcp"] entry so migrations are explicit.
function commandArrayIsOldStandalone(value) {
  if (!value || value.__t !== "array") return false;
  const items = significantItems(value);
  if (items.length !== 1) return false;
  const only = items[0];
  if (!only || only.__t !== "string") return false;
  const base = lastPathSegment(only.__v);
  return base === "code-mirror-mcp" || base.replace(/\.exe$/i, "") === "code-mirror-mcp";
}

export function insertCodeMirrorConfig(text, agentPath) {
  const tokens = tokenize(text);
  const { ast } = parseLoose(tokens);
  if (!ast || ast.__t !== "object") {
    const block = buildMCPBlock(agentPath);
    const out = [
      { type: "punct", value: "{" },
      { type: "ws", value: "\n  " },
      { type: "string", value: JSON.stringify("mcp") },
      { type: "punct", value: ":" },
      { type: "ws", value: " " },
      { type: "punct", value: "{" },
      ...block,
      { type: "ws", value: "\n  " },
      { type: "punct", value: "}" },
      { type: "ws", value: "\n" },
      { type: "punct", value: "}" },
      { type: "ws", value: "\n" },
    ];
    return serializeTokens(out);
  }
  function findProp(obj, key) {
    if (!obj || obj.__t !== "object") return null;
    for (const p of obj.__props) if (p.key === key) return p;
    return null;
  }
  const mcpProp = findProp(ast, "mcp");
  if (mcpProp && mcpProp.value && mcpProp.value.__t === "object") {
    const existing = findProp(mcpProp.value, "code-mirror");
    if (existing) {
      if (existing.value && existing.value.__t === "object") {
        const cmdProp = findProp(existing.value, "command");
        if (commandArrayMatchesExpected(cmdProp && cmdProp.value, agentPath)) {
          return null;
        }
      }
      const startTok = existing.keyStart;
      const endTok = existing.valueEnd;
      const block = buildMCPBlock(agentPath);
      const out = [
        ...tokens.slice(0, startTok),
        ...block,
        ...tokens.slice(endTok),
      ];
      return serializeTokens(out);
    }
    const closingIndex = mcpProp.value.__end - 1;
    let insertPos = closingIndex;
    while (insertPos > 0 && tokens[insertPos - 1].type === "ws") insertPos--;
    const needsComma = mcpProp.value.__props.length > 0;
    const block = buildMCPBlock(agentPath);
    const out = [
      ...tokens.slice(0, insertPos),
      ...(needsComma ? [{ type: "punct", value: "," }] : []),
      ...block,
      ...tokens.slice(closingIndex),
    ];
    return serializeTokens(out);
  }
  if (mcpProp && mcpProp.value && mcpProp.value.__t !== "object") {
    return null;
  }
  const rootCloseIndex = ast.__end - 1;
  let insertPos = rootCloseIndex;
  while (insertPos > 0 && tokens[insertPos - 1].type === "ws") insertPos--;
  const needsComma = ast.__props.length > 0;
  const mcpTokens = [
    { type: "ws", value: "\n  " },
    { type: "string", value: JSON.stringify("mcp") },
    { type: "punct", value: ":" },
    { type: "ws", value: " " },
    { type: "punct", value: "{" },
    ...buildMCPBlock(agentPath),
    { type: "ws", value: "\n  " },
    { type: "punct", value: "}" },
  ];
  let out = [
    ...tokens.slice(0, insertPos),
    ...(needsComma ? [{ type: "punct", value: "," }] : []),
    ...mcpTokens,
    ...tokens.slice(rootCloseIndex),
  ];
  return serializeTokens(out);
}

export { commandArrayIsOldStandalone, commandArrayMatchesExpected };
