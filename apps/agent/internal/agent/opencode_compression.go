package agent

import (
	"encoding/json"
	"fmt"
	"time"
)

const (
	maxInlineFieldBytes = 256 << 10
	fieldPreviewRunes   = 12000
	fieldTailRunes      = 2000
)

type compressionStats struct {
	Fields              int
	InputBytes          int
	CompressedBytes     int
	TruncatedFields     int
	TruncatedInputBytes int
	Duration            time.Duration
}

func (s compressionStats) add(other compressionStats) compressionStats {
	s.Fields += other.Fields
	s.InputBytes += other.InputBytes
	s.CompressedBytes += other.CompressedBytes
	s.TruncatedFields += other.TruncatedFields
	s.TruncatedInputBytes += other.TruncatedInputBytes
	s.Duration += other.Duration
	return s
}

func truncateImportantFieldsInRawJSON(body json.RawMessage) (json.RawMessage, compressionStats, error) {
	startedAt := time.Now()
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		return body, compressionStats{}, err
	}
	stats, err := truncateImportantFields(value)
	stats.Duration = time.Since(startedAt)
	if err != nil || stats.TruncatedFields == 0 {
		return body, stats, err
	}
	nextBody, err := json.Marshal(value)
	if err != nil {
		return body, compressionStats{}, err
	}
	return nextBody, stats, nil
}

func truncateImportantFields(value any) (compressionStats, error) {
	switch typed := value.(type) {
	case []any:
		stats := compressionStats{}
		for _, item := range typed {
			itemStats, err := truncateImportantFields(item)
			if err != nil {
				return compressionStats{}, err
			}
			stats = stats.add(itemStats)
		}
		return stats, nil
	case map[string]any:
		stats := compressionStats{}
		for key, item := range typed {
			if shouldCompressField(key) {
				text, ok := item.(string)
				textBytes := len([]byte(text))
				if ok && textBytes >= maxInlineFieldBytes {
					typed[key] = truncatedFieldValue(key, text, textBytes)
					stats.TruncatedFields++
					stats.TruncatedInputBytes += textBytes
					continue
				}
			}
			itemStats, err := truncateImportantFields(item)
			if err != nil {
				return compressionStats{}, err
			}
			stats = stats.add(itemStats)
		}
		return stats, nil
	default:
		return compressionStats{}, nil
	}
}

func shouldCompressField(key string) bool {
	switch key {
	case "patch", "diff", "output", "patchText":
		return true
	default:
		return false
	}
}

func truncatedFieldValue(key string, text string, originalBytes int) string {
	runes := []rune(text)
	if len(runes) <= fieldPreviewRunes+fieldTailRunes {
		return text
	}
	head := string(runes[:fieldPreviewRunes])
	tail := string(runes[len(runes)-fieldTailRunes:])
	return fmt.Sprintf("%s\n\n[Code Mirror truncated %s field from %d bytes for message transport. Full content omitted from this view.]\n\n%s", head, key, originalBytes, tail)
}
