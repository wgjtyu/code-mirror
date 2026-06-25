package agent

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
)

const compressedFieldMarker = "__cmCompressed"

func compressImportantFieldsInRawJSON(body json.RawMessage) (json.RawMessage, bool, error) {
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		return body, false, err
	}
	changed, err := compressImportantFields(value)
	if err != nil || !changed {
		return body, changed, err
	}
	nextBody, err := json.Marshal(value)
	if err != nil {
		return body, false, err
	}
	return nextBody, true, nil
}

func compressImportantFields(value any) (bool, error) {
	switch typed := value.(type) {
	case []any:
		changed := false
		for _, item := range typed {
			itemChanged, err := compressImportantFields(item)
			if err != nil {
				return false, err
			}
			changed = changed || itemChanged
		}
		return changed, nil
	case map[string]any:
		if typed[compressedFieldMarker] == true {
			return false, nil
		}
		changed := false
		for key, item := range typed {
			if shouldCompressField(key) {
				text, ok := item.(string)
				if ok {
					wrapped, err := compressedStringValue(text)
					if err != nil {
						return false, err
					}
					typed[key] = wrapped
					changed = true
					continue
				}
			}
			itemChanged, err := compressImportantFields(item)
			if err != nil {
				return false, err
			}
			changed = changed || itemChanged
		}
		return changed, nil
	default:
		return false, nil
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

func compressedStringValue(text string) (map[string]any, error) {
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write([]byte(text)); err != nil {
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	compressed := buffer.Bytes()
	return map[string]any{
		compressedFieldMarker: true,
		"encoding":            "gzip+base64",
		"originalBytes":       len([]byte(text)),
		"compressedBytes":     len(compressed),
		"data":                base64.StdEncoding.EncodeToString(compressed),
	}, nil
}
