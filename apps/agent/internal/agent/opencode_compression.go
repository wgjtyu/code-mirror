package agent

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"time"
)

const (
	compressedFieldMarker   = "__cmCompressed"
	minCompressedFieldBytes = 1024
)

type compressionStats struct {
	Fields          int
	InputBytes      int
	CompressedBytes int
	Duration        time.Duration
}

func (s compressionStats) add(other compressionStats) compressionStats {
	s.Fields += other.Fields
	s.InputBytes += other.InputBytes
	s.CompressedBytes += other.CompressedBytes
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
	if err != nil || stats.Fields == 0 {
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
				if ok && len([]byte(text)) >= minCompressedFieldBytes {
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

func shouldCompressField(key string) bool {
	switch key {
	case "patch", "diff", "output":
		return true
	default:
		return false
	}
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
