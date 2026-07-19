package protocol

type AttachmentUploadRequest struct {
	ProjectPath string             `json:"projectPath,omitempty"`
	SessionID   string             `json:"sessionId"`
	Files       []AttachmentUpload `json:"files"`
}

type AttachmentUpload struct {
	Name       string `json:"name"`
	MIME       string `json:"mime"`
	DataBase64 string `json:"dataBase64"`
}

type AttachmentUploadResponse struct {
	Attachments []FilePartInput `json:"attachments"`
}

type AttachmentReadRequest struct {
	SessionID string `json:"sessionId"`
	URL       string `json:"url"`
	Token     string `json:"token,omitempty"`
}

type AttachmentReadResponse struct {
	Name       string `json:"name"`
	MIME       string `json:"mime"`
	DataBase64 string `json:"dataBase64"`
}

type AttachmentDownloadRequest struct {
	SessionID string `json:"sessionId"`
	Token     string `json:"token"`
}

type AttachmentDownloadResponse struct {
	Name       string `json:"name"`
	MIME       string `json:"mime"`
	Size       int64  `json:"size"`
	DataBase64 string `json:"dataBase64"`
}

type LocalFileUploadEnvelope struct {
	Type     string `json:"type"`
	Token    string `json:"token"`
	Filename string `json:"filename"`
	MIME     string `json:"mime"`
	Size     int64  `json:"size"`
}

const LocalFileAttachmentEnvelopeType = "code-mirror-attachment-v1"

type FilePartInput struct {
	Type     string `json:"type"`
	MIME     string `json:"mime"`
	Filename string `json:"filename,omitempty"`
	URL      string `json:"url"`
}

type AttachmentTokenBinding struct {
	Token     string
	SessionID string
	Name      string
	MIME      string
	Size      int64
}
