package protocol

import (
	"encoding/base64"
	"strings"
	"testing"
)

func validPromptAttachment(name, mime string, data []byte) PiPromptAttachment {
	return PiPromptAttachment{Name: name, MIME: mime, DataBase64: base64.StdEncoding.EncodeToString(data)}
}

func TestPiPromptAttachmentValidate(t *testing.T) {
	valid := validPromptAttachment("screenshot.png", PiAttachmentMIMEImagePNG, []byte{0x89, 0x50, 0x4e, 0x47})
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid attachment rejected: %v", err)
	}
	for name, attachment := range map[string]PiPromptAttachment{
		"empty name":       validPromptAttachment("", PiAttachmentMIMETextPlain, []byte("hello")),
		"name too long":    validPromptAttachment(strings.Repeat("a", MaxPiPromptAttachmentNameBytes+1), PiAttachmentMIMETextPlain, []byte("hello")),
		"path name":        validPromptAttachment("../secret.txt", PiAttachmentMIMETextPlain, []byte("hello")),
		"control name":     validPromptAttachment("a\x00b.txt", PiAttachmentMIMETextPlain, []byte("hello")),
		"unsupported mime": validPromptAttachment("note.txt", "application/pdf", []byte("hello")),
		"empty data":       {Name: "note.txt", MIME: PiAttachmentMIMETextPlain, DataBase64: ""},
		"bad base64":       {Name: "note.txt", MIME: PiAttachmentMIMETextPlain, DataBase64: "not base64!"},
		"missing padding":  {Name: "note.txt", MIME: PiAttachmentMIMETextPlain, DataBase64: "aGVsbG8"},
		"oversized file":   validPromptAttachment("big.bin", PiAttachmentMIMEImagePNG, make([]byte, MaxPiPromptAttachmentFileBytes+1)),
	} {
		if err := attachment.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestValidatePiPromptAttachmentsBoundsCountAndTotal(t *testing.T) {
	tooMany := make([]PiPromptAttachment, 0, MaxPiPromptAttachments+1)
	for i := 0; i <= MaxPiPromptAttachments; i++ {
		tooMany = append(tooMany, validPromptAttachment("note.txt", PiAttachmentMIMETextPlain, []byte("hello")))
	}
	if err := ValidatePiPromptAttachments(tooMany); err == nil {
		t.Fatal("too many attachments accepted")
	}
	// 每个文件都在单文件上限内，但合计超过总上限时仍应拒绝。
	chunk := make([]byte, MaxPiPromptAttachmentFileBytes)
	totalTooLarge := []PiPromptAttachment{
		validPromptAttachment("a.png", PiAttachmentMIMEImagePNG, chunk),
		validPromptAttachment("b.png", PiAttachmentMIMEImagePNG, chunk),
		validPromptAttachment("c.png", PiAttachmentMIMEImagePNG, chunk),
	}
	if err := ValidatePiPromptAttachments(totalTooLarge); err == nil {
		t.Fatal("oversized total accepted")
	}
}
