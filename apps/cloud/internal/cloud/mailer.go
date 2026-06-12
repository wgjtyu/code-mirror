package cloud

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

type mailer interface {
	SendVerificationCode(email string, code string, ttl time.Duration) error
}

type mailsDevMailer struct {
	apiKey string
	apiURL string
	client *http.Client
}

func newMailsDevMailer(config Config) mailer {
	return &mailsDevMailer{
		apiKey: config.MailsAPIKey,
		apiURL: strings.TrimRight(config.MailsAPIURL, "/"),
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

func (m *mailsDevMailer) SendVerificationCode(email string, code string, ttl time.Duration) error {
	if m.apiKey == "" {
		return errors.New("email service is not configured")
	}
	if m.apiURL == "" {
		return errors.New("email service url is not configured")
	}

	minutes := int(ttl.Minutes())
	if minutes <= 0 {
		minutes = 10
	}
	body, err := json.Marshal(map[string]any{
		"to":      []string{email},
		"subject": "Verify your Code Mirror email",
		"text":    fmt.Sprintf("Your Code Mirror verification code is %s. It expires in %d minutes.", code, minutes),
	})
	if err != nil {
		return err
	}

	request, err := http.NewRequest(http.MethodPost, m.apiURL+"/v1/send", bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+m.apiKey)
	request.Header.Set("Content-Type", "application/json")

	response, err := m.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("email service returned %d", response.StatusCode)
	}
	return nil
}
