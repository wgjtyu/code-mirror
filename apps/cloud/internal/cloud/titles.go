package cloud

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	idleTitleMaxBytes        = 200
	idleTitleSuffix          = " is idle"
	idleTitleSeparator       = " / "
	idleProjectLabelMaxBytes = 96
	// 200 bytes minus the suffix, separator, and the project label budget.
	idleSessionLabelMaxBytes = idleTitleMaxBytes - len(idleTitleSuffix) - len(idleTitleSeparator) - idleProjectLabelMaxBytes
)

// boundedTitleField reduces a title source to a single sanitized line that
// fits the fixed UTF-8 byte budget: control/format characters become safe
// spaces, whitespace collapses, the value is byte-truncated without splitting
// a multi-byte character, and boundary whitespace is trimmed so the rendered
// title never has doubled separator or suffix spaces.
func boundedTitleField(value string, maxBytes int) string {
	value = sanitizeTitleLine(value)
	value = truncateUTF8Bytes(value, maxBytes)
	return strings.TrimSpace(value)
}

// sanitizeTitleLine reduces a title source to a single trimmed line: C0/C1
// control characters (including CR/LF/tab) and Unicode format controls
// (bidi overrides/isolates/embeddings, zero-width marks, and other general
// category Cf characters) become safe spaces, and whitespace runs collapse to
// a single space, while normal Unicode content is preserved.
func sanitizeTitleLine(value string) string {
	value = strings.Map(func(r rune) rune {
		if r <= 0x1F || (r >= 0x7F && r <= 0x9F) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, value)
	return strings.Join(strings.Fields(value), " ")
}

// projectBasename derives the notification project label from the project path:
// the final path segment, with surrounding slashes trimmed.
func projectBasename(projectPath string) string {
	projectName := strings.Trim(strings.TrimSpace(projectPath), "/")
	if index := strings.LastIndex(projectName, "/"); index >= 0 {
		projectName = projectName[index+1:]
	}
	return projectName
}

// truncateUTF8Bytes truncates value to at most maxBytes UTF-8 bytes without
// splitting a multi-byte character, so the result is always valid UTF-8.
func truncateUTF8Bytes(value string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(value) <= maxBytes {
		return value
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut]
}
