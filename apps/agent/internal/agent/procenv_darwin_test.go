//go:build darwin

package agent

import (
	"encoding/binary"
	"testing"
)

// buildProcArgs2Buffer constructs a KERN_PROCARGS2-style buffer:
//   - uint32 argc
//   - executable path (NUL-terminated)
//   - optional NUL padding
//   - argc NUL-terminated argv strings
//   - NUL-terminated environment KEY=VALUE strings
func buildProcArgs2Buffer(argc uint32, exe string, argv []string, env map[string]string) []byte {
	var b []byte
	argcBuf := make([]byte, 4)
	binary.LittleEndian.PutUint32(argcBuf, argc)
	b = append(b, argcBuf...)
	b = append(b, []byte(exe)...)
	b = append(b, 0)
	// Padding between exe path and argv[0].
	b = append(b, 0, 0, 0)
	for _, a := range argv {
		b = append(b, []byte(a)...)
		b = append(b, 0)
	}
	for k, v := range env {
		b = append(b, []byte(k+"="+v)...)
		b = append(b, 0)
	}
	return b
}

func TestParseKernProcArgs2EnvExtractsToken(t *testing.T) {
	buf := buildProcArgs2Buffer(2, "/usr/bin/foo", []string{"/usr/bin/foo", "--bar"}, map[string]string{
		"PATH":          "/usr/bin",
		ownershipEnvVar: "secret-token",
		"HOME":          "/Users/test",
	})
	env, err := parseKernProcArgs2Env(buf)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if env[ownershipEnvVar] != "secret-token" {
		t.Fatalf("expected token, got %q (env %#v)", env[ownershipEnvVar], env)
	}
	if env["PATH"] != "/usr/bin" || env["HOME"] != "/Users/test" {
		t.Fatalf("unexpected env: %#v", env)
	}
}

func TestParseKernProcArgs2EnvHandlesPadding(t *testing.T) {
	// Extra NUL padding between the exe path and argv must not be consumed as
	// arguments, which would misalign the environment block.
	var b []byte
	argcBuf := make([]byte, 4)
	binary.LittleEndian.PutUint32(argcBuf, 1)
	b = append(b, argcBuf...)
	b = append(b, []byte("/bin/x")...)
	b = append(b, 0)
	// 5 bytes of padding.
	b = append(b, 0, 0, 0, 0, 0)
	b = append(b, []byte("/bin/x")...)
	b = append(b, 0)
	b = append(b, []byte(ownershipEnvVar+"=tok")...)
	b = append(b, 0)

	env, err := parseKernProcArgs2Env(b)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if env[ownershipEnvVar] != "tok" {
		t.Fatalf("expected tok, got %q (env %#v)", env[ownershipEnvVar], env)
	}
}

func TestParseKernProcArgs2EnvInflatedArgc(t *testing.T) {
	// argc larger than the available argv strings must not panic; the parser
	// stops at the buffer boundary. Because argc overshoots the real argv
	// region, the environment block cannot be reliably located, so the result
	// may be partial — the guarantee is only safety, not completeness.
	var b []byte
	argcBuf := make([]byte, 4)
	binary.LittleEndian.PutUint32(argcBuf, 100)
	b = append(b, argcBuf...)
	b = append(b, []byte("/bin/x")...)
	b = append(b, 0)
	b = append(b, []byte("/bin/x")...)
	b = append(b, 0)
	b = append(b, []byte(ownershipEnvVar+"=abc")...)
	b = append(b, 0)

	_, err := parseKernProcArgs2Env(b)
	if err != nil {
		t.Fatalf("parse should not error on inflated argc, got: %v", err)
	}
}

func TestParseKernProcArgs2EnvShortBuffer(t *testing.T) {
	if _, err := parseKernProcArgs2Env([]byte{0, 1, 2}); err == nil {
		t.Fatal("expected error for short buffer")
	}
}
