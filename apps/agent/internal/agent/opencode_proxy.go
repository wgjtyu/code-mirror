package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type OpencodeProxy struct {
	Manager        *OpencodeManager
	HTTPClient     *http.Client
	ResolveBaseURL func(projectPath string) (string, error)
}

func (p *OpencodeProxy) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if !protocol.IsAllowedOpencodeRequest(request.Method, request.Path) {
		return protocol.Envelope{OK: false, Status: http.StatusForbidden, Error: "opencode request is not allowed"}, nil
	}

	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return protocol.Envelope{}, err
	}
	targetURL, err := joinURL(baseURL, request.Path, request.Query)
	if err != nil {
		return protocol.Envelope{}, err
	}

	httpRequest, err := http.NewRequestWithContext(ctx, request.Method, targetURL, bytes.NewReader(request.Body))
	if err != nil {
		return protocol.Envelope{}, err
	}
	if len(request.Body) > 0 {
		httpRequest.Header.Set("Content-Type", "application/json")
	}

	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		zap.L().Error("opencode proxy request failed",
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("projectPath", request.ProjectPath),
			zap.String("targetURL", targetURL),
			zap.Error(err),
		)
		return protocol.Envelope{}, err
	}
	defer response.Body.Close()

	body, err := io.ReadAll(io.LimitReader(response.Body, protocol.TunnelReadLimit+1))
	if err != nil {
		return protocol.Envelope{}, err
	}
	if len(body) > protocol.TunnelReadLimit {
		return protocol.Envelope{
			OK:     false,
			Status: http.StatusBadGateway,
			Error:  fmt.Sprintf("opencode response exceeds %d byte tunnel limit", protocol.TunnelReadLimit),
		}, nil
	}
	if len(body) == 0 {
		body = []byte("null")
	}
	if !json.Valid(body) {
		body, _ = json.Marshal(string(body))
	}

	return protocol.Envelope{
		OK:     response.StatusCode >= 200 && response.StatusCode < 300,
		Status: response.StatusCode,
		Body:   json.RawMessage(body),
	}, nil
}

func (p *OpencodeProxy) baseURL(ctx context.Context, projectPath string) (string, error) {
	if p.ResolveBaseURL != nil {
		return p.ResolveBaseURL(projectPath)
	}
	if p.Manager == nil {
		return "", fmt.Errorf("opencode manager is not configured")
	}
	if projectPath == "" {
		projectPath = "."
	}
	instance, err := p.Manager.EnsureRunning(ctx, projectPath)
	if err != nil {
		zap.L().Error("opencode proxy request failed",
			zap.String("projectPath", projectPath),
			zap.Error(err),
		)
		return "", err
	}
	return instance.BaseURL(), nil
}

func joinURL(baseURL string, path string, query string) (string, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return "", err
	}
	parsed.Path = path
	parsed.RawQuery = query
	return parsed.String(), nil
}
