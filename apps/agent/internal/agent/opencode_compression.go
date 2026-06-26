package agent

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"time"
)

const (
	compressedFieldMarker   = "__cmCompressed"
	minCompressedFieldBytes = 1024
	maxInlineFieldBytes     = 256 << 10
	fieldPreviewRunes       = 12000
	fieldTailRunes          = 2000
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

func compressImportantFieldsInRawJSON(body json.RawMessage) (json.RawMessage, compressionStats, error) {
	startedAt := time.Now()
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		return body, compressionStats{}, err
	}
	stats, err := compressImportantFields(value)
	stats.Duration = time.Since(startedAt)
	if err != nil || (stats.Fields == 0 && stats.TruncatedFields == 0) {
		return body, stats, err
	}
	nextBody, err := json.Marshal(value)
	if err != nil {
		return body, compressionStats{}, err
	}
	return nextBody, stats, nil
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

func compressImportantFields(value any) (compressionStats, error) {
	switch typed := value.(type) {
	case []any:
		stats := compressionStats{}
		for _, item := range typed {
			itemStats, err := compressImportantFields(item)
			if err != nil {
				return compressionStats{}, err
			}
			stats = stats.add(itemStats)
		}
		return stats, nil
	case map[string]any:
		if typed[compressedFieldMarker] == true {
			return compressionStats{}, nil
		}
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
				if ok && textBytes >= minCompressedFieldBytes {
					wrapped, fieldStats, err := compressedStringValue(text)
					if err != nil {
						return compressionStats{}, err
					}
					typed[key] = wrapped
					stats = stats.add(fieldStats)
					continue
				}
			}
			itemStats, err := compressImportantFields(item)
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

func compressedStringValue(text string) (map[string]any, compressionStats, error) {
	var buffer bytes.Buffer
	writer, err := gzip.NewWriterLevel(&buffer, gzip.BestSpeed)
	if err != nil {
		return nil, compressionStats{}, err
	}
	if _, err := writer.Write([]byte(text)); err != nil {
		_ = writer.Close()
		return nil, compressionStats{}, err
	}
	if err := writer.Close(); err != nil {
		return nil, compressionStats{}, err
	}
	compressed := buffer.Bytes()
	return map[string]any{
		compressedFieldMarker: true,
		"encoding":            "gzip+base64",
		"originalBytes":       len([]byte(text)),
		"compressedBytes":     len(compressed),
		"data":                base64.StdEncoding.EncodeToString(compressed),
	}, compressionStats{Fields: 1, InputBytes: len([]byte(text)), CompressedBytes: len(compressed)}, nil
}
