package protocol

import (
	"fmt"
	"strings"
)

// 编码后端标识。后端是会话属性，不是项目或设备属性（ADR-0163）。
const (
	// BackendPi 是现有 Pi SDK sidecar 后端。
	BackendPi = "pi"
	// BackendAgy 是 Google Antigravity CLI 的 ACP 后端。
	BackendAgy = "agy"
	// BackendCodex 是 OpenAI Codex CLI 的 App Server 后端（ADR-0172）。
	BackendCodex = "codex"
	// MaxBackendIDBytes 限制后端标识长度，避免协议与存储被无界字符串占用。
	MaxBackendIDBytes = 32
)

// NormalizeBackend 返回规范化的后端标识。空值等价于 pi，保证旧请求与旧
// 数据在升级后保持原语义。
func NormalizeBackend(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return BackendPi
	}
	return trimmed
}

// ValidateBackendID 只校验后端标识的语法，不判断设备是否支持。后端标识是
// 可扩展字符串，为将来的更多后端留位置；具体支持情况由设备能力文档声明。
func ValidateBackendID(value string) error {
	if value == "" {
		return fmt.Errorf("backend required")
	}
	if len(value) > MaxBackendIDBytes {
		return fmt.Errorf("backend too long")
	}
	for index := 0; index < len(value); index++ {
		char := value[index]
		switch {
		case char >= 'a' && char <= 'z':
		case char >= '0' && char <= '9':
			if index == 0 {
				return fmt.Errorf("backend must start with a letter")
			}
		case char == '-':
			if index == 0 {
				return fmt.Errorf("backend must start with a letter")
			}
		default:
			return fmt.Errorf("backend contains invalid characters")
		}
	}
	return nil
}

// IsKnownBackend 报告标识是否属于当前已实现的后端。未知但语法合法的后端
// 仍然可以出现在会话记录中，只是不支持聊天操作。
func IsKnownBackend(value string) bool {
	return value == BackendPi || value == BackendAgy || value == BackendCodex
}
