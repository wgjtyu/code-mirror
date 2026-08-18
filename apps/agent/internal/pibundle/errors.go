// Package pibundle resolves the bundled Pi runtime (Node + bridge) that is
// embedded into production Agent builds. The payload is a deterministic ZIP
// archive that is extracted once into a content-addressed cache and reused
// until the archive changes.
//
// Availability and payload access are gated by build tag: only prod-tagged
// builds embed the archive. Non-prod builds report that no payload is available
// and compile without requiring the generated asset to exist.
package pibundle

import (
	"errors"
	"fmt"
)

// ErrorCategory classifies a bundle failure so callers can map it to a stable,
// user-actionable state without surfacing raw errors. The categories mirror the
// failure taxonomy in ADR-0054.
type ErrorCategory string

const (
	// ErrMissingPayload means no embedded bundle is available for this build/target.
	ErrMissingPayload ErrorCategory = "missing_payload"
	// ErrExtractDenied means a filesystem/perms/cache-dir creation failure.
	ErrExtractDenied ErrorCategory = "extract_denied"
	// ErrIntegrityMismatch means a manifest or per-file hash/size mismatch.
	ErrIntegrityMismatch ErrorCategory = "integrity_mismatch"
	// ErrHardeningRejected means a traversal/symlink/special entry was found.
	ErrHardeningRejected ErrorCategory = "hardening_rejected"
	// ErrNodeExecutableDenied means chmod +x on the extracted Node binary failed.
	ErrNodeExecutableDenied ErrorCategory = "node_executable_denied"
)

// bundleError is the concrete error type returned by this package. It carries a
// category and optional wrapped cause but never embeds secrets.
type bundleError struct {
	cat ErrorCategory
	msg string
	err error
}

func (e *bundleError) Error() string {
	if e.err != nil {
		return string(e.cat) + ": " + e.msg + ": " + e.err.Error()
	}
	return string(e.cat) + ": " + e.msg
}

func (e *bundleError) Unwrap() error {
	return e.err
}

// Category returns the stable category for diagnostic mapping.
func (e *bundleError) Category() ErrorCategory {
	return e.cat
}

// CategoryOf extracts the ErrorCategory from err, or "" if it is not a
// bundleError.
func CategoryOf(err error) ErrorCategory {
	var be *bundleError
	if errors.As(err, &be) {
		return be.cat
	}
	return ""
}

// NewBundleError constructs a bundleError carrying the given category. It lets
// callers (including tests) build categorized errors without exposing the
// concrete type.
func NewBundleError(cat ErrorCategory, msg string) error {
	return &bundleError{cat: cat, msg: msg}
}

func errCat(cat ErrorCategory, msg string, err error) *bundleError {
	return &bundleError{cat: cat, msg: msg, err: err}
}

func errCatf(cat ErrorCategory, err error, format string, args ...any) *bundleError {
	return &bundleError{cat: cat, msg: fmt.Sprintf(format, args...), err: err}
}
