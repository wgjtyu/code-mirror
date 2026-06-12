package cloud

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type turnstileVerifier interface {
	Verify(token string, remoteIP string) error
}

type cloudflareTurnstileVerifier struct {
	secretKey string
	verifyURL string
	client    *http.Client
}

func newTurnstileVerifier(config Config) turnstileVerifier {
	return &cloudflareTurnstileVerifier{
		secretKey: config.TurnstileSecretKey,
		verifyURL: config.TurnstileVerifyURL,
		client:    &http.Client{Timeout: 10 * time.Second},
	}
}

func (v *cloudflareTurnstileVerifier) Verify(token string, remoteIP string) error {
	if token == "" {
		return errors.New("turnstile token is required")
	}
	if v.secretKey == "" {
		return errors.New("turnstile is not configured")
	}
	form := url.Values{}
	form.Set("secret", v.secretKey)
	form.Set("response", token)
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}

	request, err := http.NewRequest(http.MethodPost, v.verifyURL, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	response, err := v.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return errors.New("turnstile verification failed")
	}
	var body struct {
		Success bool `json:"success"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		return err
	}
	if !body.Success {
		return errors.New("turnstile verification failed")
	}
	return nil
}
