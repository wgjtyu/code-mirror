package protocol

type BackendKind string

const (
	BackendKindOpencode BackendKind = "opencode"
	BackendKindPi       BackendKind = "pi"
	BackendKindHybrid   BackendKind = "hybrid"
)

func IsValidBackendKind(kind BackendKind) bool {
	return kind == BackendKindOpencode || kind == BackendKindPi || kind == BackendKindHybrid
}

func SupportsOpencode(mode BackendKind) bool {
	return mode == BackendKindOpencode || mode == BackendKindHybrid
}

func SupportsPi(mode BackendKind) bool {
	return mode == BackendKindPi || mode == BackendKindHybrid
}

func SupportsBackend(mode BackendKind, backend BackendKind) bool {
	switch backend {
	case BackendKindOpencode:
		return SupportsOpencode(mode)
	case BackendKindPi:
		return SupportsPi(mode)
	}
	return false
}
