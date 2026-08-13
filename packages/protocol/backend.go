package protocol

type BackendKind string

const (
	BackendKindOpencode BackendKind = "opencode"
	BackendKindPi       BackendKind = "pi"
)

func IsValidBackendKind(kind BackendKind) bool {
	return kind == BackendKindOpencode || kind == BackendKindPi
}
