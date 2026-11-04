package protocol

import (
	"encoding/base64"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Pi prompt attachments travel through the relay inside chat.prompt. They are
// bounded because Cloud, the Agent, and the sidecar all buffer the request
// before Pi receives it. Images become native Pi image content; text/plain
// files become bounded <file> blocks in the prompt text.
const (
	MaxPiPromptAttachments     = 4
	MaxPiPromptAttachmentBytes = 4 << 20
	// MaxPiPromptAttachmentFileBytes is the decoded size of one attachment.
	MaxPiPromptAttachmentFileBytes = 2 << 20
	// MaxPiPromptAttachmentTextBytes bounds one text file after UTF-8 decode.
	MaxPiPromptAttachmentTextBytes = 128 << 10
	MaxPiPromptAttachmentNameBytes = 255
)

const (
	PiAttachmentMIMEImagePNG  = "image/png"
	PiAttachmentMIMEImageJPEG = "image/jpeg"
	PiAttachmentMIMEImageWebP = "image/webp"
	PiAttachmentMIMEImageGIF  = "image/gif"
	PiAttachmentMIMETextPlain = "text/plain"
)

// PiPromptAttachment is one Web-supplied prompt attachment. DataBase64 is
// standard base64 without whitespace. The name is display metadata only; it is
// never used as a filesystem path.
type PiPromptAttachment struct {
	Name       string `json:"name"`
	MIME       string `json:"mime"`
	DataBase64 string `json:"dataBase64"`
}

// DecodePiPromptAttachment returns the decoded bytes after a strict base64
// check. Validation happens before the sidecar is called, so malformed input
// never reaches Pi.
func DecodePiPromptAttachment(attachment PiPromptAttachment) ([]byte, error) {
	decoded, err := base64.StdEncoding.Strict().DecodeString(attachment.DataBase64)
	if err != nil {
		return nil, fmt.Errorf("invalid attachment data")
	}
	if len(decoded) == 0 || len(decoded) > MaxPiPromptAttachmentFileBytes {
		return nil, fmt.Errorf("invalid attachment size")
	}
	return decoded, nil
}

func validPiAttachmentMIME(mime string) bool {
	switch mime {
	case PiAttachmentMIMEImagePNG,
		PiAttachmentMIMEImageJPEG,
		PiAttachmentMIMEImageWebP,
		PiAttachmentMIMEImageGIF,
		PiAttachmentMIMETextPlain:
		return true
	default:
		return false
	}
}

func (a PiPromptAttachment) Validate() error {
	if a.Name == "" || len(a.Name) > MaxPiPromptAttachmentNameBytes || !utf8.ValidString(a.Name) || strings.TrimSpace(a.Name) == "" {
		return fmt.Errorf("invalid attachment name")
	}
	for _, char := range a.Name {
		if unicode.IsControl(char) || char == '/' || char == '\\' {
			return fmt.Errorf("invalid attachment name")
		}
	}
	if !validPiAttachmentMIME(a.MIME) {
		return fmt.Errorf("invalid attachment mime")
	}
	if _, err := DecodePiPromptAttachment(a); err != nil {
		return err
	}
	return nil
}

// ValidatePiPromptAttachments bounds count, per-file bytes, and total decoded
// bytes. The sidecar repeats these checks so a stale Agent cannot bypass them.
func ValidatePiPromptAttachments(attachments []PiPromptAttachment) error {
	if len(attachments) > MaxPiPromptAttachments {
		return fmt.Errorf("too many attachments")
	}
	total := 0
	for _, attachment := range attachments {
		if err := attachment.Validate(); err != nil {
			return err
		}
		decoded, err := DecodePiPromptAttachment(attachment)
		if err != nil {
			return err
		}
		total += len(decoded)
		if total > MaxPiPromptAttachmentBytes {
			return fmt.Errorf("attachments too large")
		}
	}
	return nil
}
