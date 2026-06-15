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
}

type AttachmentReadResponse struct {
	Name       string `json:"name"`
	MIME       string `json:"mime"`
	DataBase64 string `json:"dataBase64"`
}

type FilePartInput struct {
	Type     string `json:"type"`
	MIME     string `json:"mime"`
	Filename string `json:"filename,omitempty"`
	URL      string `json:"url"`
}
