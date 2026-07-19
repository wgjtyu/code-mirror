package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"go.uber.org/zap"
)

var (
	mcpRegisterOnce sync.Once
)

func EnsureMCPRegistered() {
	mcpRegisterOnce.Do(func() {
		go ensureMCPRegistered()
	})
}

func ensureMCPRegistered() {
	agentPath, err := os.Executable()
	if err != nil {
		return
	}
	configPath, err := resolveOpenCodeConfigPath()
	if err != nil {
		zap.L().Debug("opencode config path unavailable; skipping MCP registration", zap.Error(err))
		return
	}
	if err := registerMCPInConfig(configPath, agentPath); err != nil {
		zap.L().Debug("mcp auto registration failed", zap.Error(err))
		return
	}
	zap.L().Info("code-mirror MCP server registered", zap.String("agentPath", agentPath), zap.String("configPath", configPath))
}

// resolveOpenCodeConfigPath returns the path to opencode.jsonc following XDG
// Base Directory conventions, which is what OpenCode itself uses — even on
// macOS. This intentionally does NOT use Go's os.UserConfigDir(), which on
// Darwin returns ~/Library/Application Support and would write to a location
// OpenCode never reads.
//
//   - If XDG_CONFIG_HOME is set and non-empty, return
//     $XDG_CONFIG_HOME/opencode/opencode.jsonc.
//   - Otherwise, return $HOME/.config/opencode/opencode.jsonc.
//   - If HOME is unset/empty, return an error (we have no reliable default).
func resolveOpenCodeConfigPath() (string, error) {
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "opencode", "opencode.jsonc"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home dir: %w", err)
	}
	if home == "" {
		return "", fmt.Errorf("HOME is empty; cannot locate opencode config")
	}
	return filepath.Join(home, ".config", "opencode", "opencode.jsonc"), nil
}

// resolveMCPCommand returns the [executable, "mcp"] argv pair that should be
// written to opencode.jsonc for the given absolute agent executable path.
func resolveMCPCommand(agentExecutable string) [2]string {
	return [2]string{agentExecutable, "mcp"}
}

func registerMCPInConfig(configPath, agentPath string) error {
	var existing string
	if data, err := os.ReadFile(configPath); err == nil {
		existing = string(data)
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("read opencode config: %w", err)
	}
	updated, err := insertCodeMirrorMCPConfig(existing, agentPath)
	if err != nil {
		return err
	}
	if updated == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(configPath), 0o700); err != nil {
		return fmt.Errorf("mkdir config dir: %w", err)
	}
	if err := os.WriteFile(configPath, []byte(updated), 0o600); err != nil {
		return fmt.Errorf("write opencode config: %w", err)
	}
	return nil
}

// insertCodeMirrorMCPConfig returns the updated JSONC document, or an empty
// string (with nil error) when the file already contains a correct
// code-mirror entry. The command is written as the two-item array
// [agentPath, "mcp"]. A prior single-element [".../code-mirror-mcp"] entry
// (the old standalone shape) is treated as needing migration.
func insertCodeMirrorMCPConfig(text, agentPath string) (string, error) {
	tokens := tokenizeJSONC(text)
	tree, err := parseLooseJSONC(tokens)
	if err != nil {
		return "", err
	}
	buildBlock := func() []jsoncToken {
		return buildMCPTokenBlock(agentPath)
	}
	buildMCPWrapper := func() []jsoncToken {
		return []jsoncToken{
			{kind: jsoncTokWS, value: "\n  "},
			{kind: jsoncTokString, value: `"mcp"`},
			{kind: jsoncTokPunct, value: ":"},
			{kind: jsoncTokWS, value: " "},
			{kind: jsoncTokPunct, value: "{"},
		}
	}
	if tree == nil || tree.kind != jsoncValObject {
		out := []jsoncToken{{kind: jsoncTokPunct, value: "{"}}
		out = append(out, buildMCPWrapper()...)
		out = append(out, buildBlock()...)
		out = append(out,
			jsoncToken{kind: jsoncTokWS, value: "\n  "},
			jsoncToken{kind: jsoncTokPunct, value: "}"},
			jsoncToken{kind: jsoncTokWS, value: "\n"},
			jsoncToken{kind: jsoncTokPunct, value: "}"},
			jsoncToken{kind: jsoncTokWS, value: "\n"},
		)
		return serializeJSONCTokens(out), nil
	}
	mcpProp := findJSONCProp(tree, "mcp")
	if mcpProp != nil && mcpProp.value != nil && mcpProp.value.kind == jsoncValObject {
		existing := findJSONCProp(mcpProp.value, "code-mirror")
		if existing != nil {
			if existing.value != nil && existing.value.kind == jsoncValObject {
				cmdProp := findJSONCProp(existing.value, "command")
				if commandArrayMatchesExpected(cmdProp, agentPath) {
					return "", nil
				}
			}
			out := append([]jsoncToken(nil), tokens[:existing.keyStart]...)
			out = append(out, buildBlock()...)
			out = append(out, tokens[existing.valueEnd:]...)
			return serializeJSONCTokens(out), nil
		}
		closingIndex := mcpProp.value.end - 1
		insertPos := closingIndex
		for insertPos > 0 && tokens[insertPos-1].kind == jsoncTokWS {
			insertPos--
		}
		needsComma := len(mcpProp.value.props) > 0
		var out []jsoncToken
		out = append(out, tokens[:insertPos]...)
		if needsComma {
			out = append(out, jsoncToken{kind: jsoncTokPunct, value: ","})
		}
		out = append(out, buildBlock()...)
		out = append(out, tokens[closingIndex:]...)
		return serializeJSONCTokens(out), nil
	}
	if mcpProp != nil && (mcpProp.value == nil || mcpProp.value.kind != jsoncValObject) {
		return "", fmt.Errorf("existing `mcp` key is not an object; refusing to overwrite")
	}
	rootCloseIndex := tree.end - 1
	insertPos := rootCloseIndex
	for insertPos > 0 && tokens[insertPos-1].kind == jsoncTokWS {
		insertPos--
	}
	needsComma := len(tree.props) > 0
	mcpTokens := []jsoncToken{
		{kind: jsoncTokWS, value: "\n  "},
		{kind: jsoncTokString, value: `"mcp"`},
		{kind: jsoncTokPunct, value: ":"},
		{kind: jsoncTokWS, value: " "},
		{kind: jsoncTokPunct, value: "{"},
	}
	mcpTokens = append(mcpTokens, buildBlock()...)
	mcpTokens = append(mcpTokens, jsoncToken{kind: jsoncTokWS, value: "\n  "}, jsoncToken{kind: jsoncTokPunct, value: "}"})
	var out []jsoncToken
	out = append(out, tokens[:insertPos]...)
	if needsComma {
		out = append(out, jsoncToken{kind: jsoncTokPunct, value: ","})
	}
	out = append(out, mcpTokens...)
	out = append(out, tokens[rootCloseIndex:]...)
	return serializeJSONCTokens(out), nil
}

// commandArrayMatchesExpected returns true when the command property is a
// two-element array containing exactly [agentPath, "mcp"].
func commandArrayMatchesExpected(prop *jsoncProp, agentPath string) bool {
	if prop == nil || prop.value == nil || prop.value.kind != jsoncValArray {
		return false
	}
	// parseLooseJSONC skips whitespace/comments during parsing, so items only
	// contains significant values.
	if len(prop.value.items) != 2 {
		return false
	}
	first := prop.value.items[0]
	second := prop.value.items[1]
	return first != nil && first.kind == jsoncValString && first.stringValue == agentPath &&
		second != nil && second.kind == jsoncValString && second.stringValue == "mcp"
}

// commandArrayIsOldStandalone returns true when the command property is a
// single-element array whose value is a path ending in the old standalone
// binary name "code-mirror-mcp". Used to recognise pre-migration configs.
func commandArrayIsOldStandalone(prop *jsoncProp) bool {
	if prop == nil || prop.value == nil || prop.value.kind != jsoncValArray {
		return false
	}
	if len(prop.value.items) != 1 {
		return false
	}
	only := prop.value.items[0]
	if only == nil || only.kind != jsoncValString {
		return false
	}
	base := lastPathSegment(only.stringValue)
	return base == "code-mirror-mcp" || strings.TrimSuffix(base, ".exe") == "code-mirror-mcp"
}

// lastPathSegment returns the final segment of path, treating both '/' and
// '\\' as separators so the check works regardless of which slash style a
// (possibly Windows) config file used.
func lastPathSegment(path string) string {
	idx := strings.LastIndexAny(path, "/\\")
	if idx < 0 {
		return path
	}
	return path[idx+1:]
}

func buildMCPTokenBlock(agentPath string) []jsoncToken {
	return []jsoncToken{
		{kind: jsoncTokWS, value: "\n    "},
		{kind: jsoncTokString, value: `"code-mirror"`},
		{kind: jsoncTokPunct, value: ":"},
		{kind: jsoncTokWS, value: " "},
		{kind: jsoncTokPunct, value: "{"},
		{kind: jsoncTokWS, value: "\n      "},
		{kind: jsoncTokString, value: `"type"`},
		{kind: jsoncTokPunct, value: ":"},
		{kind: jsoncTokWS, value: " "},
		{kind: jsoncTokString, value: `"local"`},
		{kind: jsoncTokPunct, value: ","},
		{kind: jsoncTokWS, value: "\n      "},
		{kind: jsoncTokString, value: `"command"`},
		{kind: jsoncTokPunct, value: ":"},
		{kind: jsoncTokWS, value: " "},
		{kind: jsoncTokPunct, value: "["},
		{kind: jsoncTokString, value: `"` + escapeJSONString(agentPath) + `"`},
		{kind: jsoncTokPunct, value: ","},
		{kind: jsoncTokWS, value: " "},
		{kind: jsoncTokString, value: `"mcp"`},
		{kind: jsoncTokPunct, value: "]"},
		{kind: jsoncTokWS, value: "\n    "},
		{kind: jsoncTokPunct, value: "}"},
		{kind: jsoncTokWS, value: "\n  "},
	}
}

func escapeJSONString(s string) string {
	b, _ := json.Marshal(s)
	return strings.TrimPrefix(strings.TrimSuffix(string(b), `"`), `"`)
}

// --- Minimal JSONC tokenizer/parser (dependency-free) ------------------------

type jsoncTokKind int

const (
	jsoncTokWS jsoncTokKind = iota
	jsoncTokLineComment
	jsoncTokBlockComment
	jsoncTokString
	jsoncTokPunct
	jsoncTokWord
)

type jsoncToken struct {
	kind  jsoncTokKind
	value string
}

type jsoncValKind int

const (
	jsoncValObject jsoncValKind = iota
	jsoncValArray
	jsoncValString
	jsoncValWord
	jsoncValUnknown
)

type jsoncValue struct {
	kind        jsoncValKind
	stringValue string
	wordValue   string
	props       []*jsoncProp
	items       []*jsoncValue
	start       int
	end         int
}

type jsoncProp struct {
	key      string
	value    *jsoncValue
	keyStart int
	valueEnd int
}

func tokenizeJSONC(text string) []jsoncToken {
	var tokens []jsoncToken
	i := 0
	for i < len(text) {
		ch := text[i]
		if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' {
			j := i
			for j < len(text) {
				c := text[j]
				if c != ' ' && c != '\t' && c != '\n' && c != '\r' {
					break
				}
				j++
			}
			tokens = append(tokens, jsoncToken{kind: jsoncTokWS, value: text[i:j]})
			i = j
			continue
		}
		if ch == '/' && i+1 < len(text) && text[i+1] == '/' {
			j := i + 2
			for j < len(text) && text[j] != '\n' {
				j++
			}
			tokens = append(tokens, jsoncToken{kind: jsoncTokLineComment, value: text[i:j]})
			i = j
			continue
		}
		if ch == '/' && i+1 < len(text) && text[i+1] == '*' {
			j := i + 2
			for j < len(text) && !(text[j] == '*' && j+1 < len(text) && text[j+1] == '/') {
				j++
			}
			if j+1 < len(text) {
				j += 2
			} else {
				j = len(text)
			}
			tokens = append(tokens, jsoncToken{kind: jsoncTokBlockComment, value: text[i:j]})
			i = j
			continue
		}
		if ch == '"' {
			j := i + 1
			for j < len(text) {
				if text[j] == '\\' {
					j += 2
					continue
				}
				if text[j] == '"' {
					j++
					break
				}
				j++
			}
			tokens = append(tokens, jsoncToken{kind: jsoncTokString, value: text[i:j]})
			i = j
			continue
		}
		if strings.ContainsRune("{}[]:,", rune(ch)) {
			tokens = append(tokens, jsoncToken{kind: jsoncTokPunct, value: string(ch)})
			i++
			continue
		}
		j := i
		for j < len(text) {
			c := text[j]
			if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
				break
			}
			if strings.ContainsRune("{}[]:,\"/", rune(c)) {
				break
			}
			j++
		}
		tokens = append(tokens, jsoncToken{kind: jsoncTokWord, value: text[i:j]})
		i = j
	}
	return tokens
}

func parseJSONStringToken(t jsoncToken) (string, error) {
	var s string
	if err := json.Unmarshal([]byte(t.value), &s); err != nil {
		return "", err
	}
	return s, nil
}

func parseLooseJSONC(tokens []jsoncToken) (*jsoncValue, error) {
	pos := 0
	peek := func() *jsoncToken {
		if pos >= len(tokens) {
			return nil
		}
		return &tokens[pos]
	}
	skipWS := func() {
		for pos < len(tokens) {
			k := tokens[pos].kind
			if k == jsoncTokWS || k == jsoncTokLineComment || k == jsoncTokBlockComment {
				pos++
				continue
			}
			break
		}
	}
	accept := func(k jsoncTokKind, v string) bool {
		skipWS()
		if pos >= len(tokens) || tokens[pos].kind != k {
			return false
		}
		if v != "" && tokens[pos].value != v {
			return false
		}
		pos++
		return true
	}
	var parseValue func() (*jsoncValue, error)
	var parseObject func() (*jsoncValue, error)
	var parseArray func() (*jsoncValue, error)
	parseValue = func() (*jsoncValue, error) {
		skipWS()
		t := peek()
		if t == nil {
			return nil, nil
		}
		if t.kind == jsoncTokString {
			pos++
			s, err := parseJSONStringToken(*t)
			if err != nil {
				return nil, err
			}
			return &jsoncValue{kind: jsoncValString, stringValue: s}, nil
		}
		if t.kind == jsoncTokPunct && t.value == "{" {
			return parseObject()
		}
		if t.kind == jsoncTokPunct && t.value == "[" {
			return parseArray()
		}
		if t.kind == jsoncTokWord {
			pos++
			return &jsoncValue{kind: jsoncValWord, wordValue: t.value}, nil
		}
		pos++
		return &jsoncValue{kind: jsoncValUnknown, wordValue: t.value}, nil
	}
	parseObject = func() (*jsoncValue, error) {
		start := pos
		pos++
		obj := &jsoncValue{kind: jsoncValObject, start: start}
		skipWS()
		for pos < len(tokens) {
			if accept(jsoncTokPunct, "}") {
				obj.end = pos
				return obj, nil
			}
			keyStart := pos
			skipWS()
			keyTok := peek()
			if keyTok == nil || (keyTok.kind != jsoncTokString && keyTok.kind != jsoncTokWord) {
				break
			}
			pos++
			var key string
			if keyTok.kind == jsoncTokString {
				s, err := parseJSONStringToken(*keyTok)
				if err != nil {
					return nil, err
				}
				key = s
			} else {
				key = keyTok.value
			}
			skipWS()
			if !accept(jsoncTokPunct, ":") {
				break
			}
			val, err := parseValue()
			if err != nil {
				return nil, err
			}
			obj.props = append(obj.props, &jsoncProp{key: key, value: val, keyStart: keyStart, valueEnd: pos})
			skipWS()
			accept(jsoncTokPunct, ",")
			skipWS()
		}
		obj.end = pos
		return obj, nil
	}
	parseArray = func() (*jsoncValue, error) {
		pos++
		arr := &jsoncValue{kind: jsoncValArray}
		skipWS()
		for pos < len(tokens) {
			if accept(jsoncTokPunct, "]") {
				return arr, nil
			}
			item, err := parseValue()
			if err != nil {
				return nil, err
			}
			arr.items = append(arr.items, item)
			skipWS()
			accept(jsoncTokPunct, ",")
			skipWS()
		}
		return arr, nil
	}
	val, err := parseValue()
	if err != nil {
		return nil, err
	}
	return val, nil
}

func serializeJSONCTokens(tokens []jsoncToken) string {
	var b strings.Builder
	for _, t := range tokens {
		b.WriteString(t.value)
	}
	return b.String()
}

func findJSONCProp(obj *jsoncValue, key string) *jsoncProp {
	if obj == nil || obj.kind != jsoncValObject {
		return nil
	}
	for _, p := range obj.props {
		if p.key == key {
			return p
		}
	}
	return nil
}
