package cloud

import (
	"bytes"
	"crypto/elliptic"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"net/mail"
	"net/url"
	"strings"
)

// canonicalVAPIDKey decodes a VAPID key from either base64url or standard
// base64 and re-encodes it as canonical (unpadded) base64url, which is the
// encoding the webpush-go dependency and push services expect. Accepting
// standard base64 only as an input and re-encoding it keeps the dependency's
// own decode step deterministic.
func canonicalVAPIDKey(value string) (string, error) {
	raw, err := decodeVAPIDKey(value)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func decodeVAPIDPublicKey(value string) ([]byte, error) {
	raw, err := decodeVAPIDKey(value)
	if err != nil {
		return nil, err
	}
	if len(raw) != 65 || raw[0] != 0x04 {
		return nil, fmt.Errorf("public key must be an uncompressed P-256 point")
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), raw)
	if x == nil || !elliptic.P256().IsOnCurve(x, y) {
		return nil, fmt.Errorf("public key is not a valid P-256 point")
	}
	return raw, nil
}

func decodeVAPIDPrivateKey(value string) ([]byte, error) {
	raw, err := decodeVAPIDKey(value)
	if err != nil {
		return nil, err
	}
	if len(raw) != 32 {
		return nil, fmt.Errorf("private key must be 32 bytes")
	}
	scalar := new(big.Int).SetBytes(raw)
	order := elliptic.P256().Params().N
	if scalar.Sign() <= 0 || scalar.Cmp(order) >= 0 {
		return nil, fmt.Errorf("private key scalar is out of range")
	}
	return raw, nil
}

func decodeVAPIDKey(value string) ([]byte, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil, fmt.Errorf("vapid key is required")
	}
	if decoded, err := base64.RawURLEncoding.DecodeString(trimmed); err == nil {
		return decoded, nil
	}
	if decoded, err := base64.StdEncoding.DecodeString(trimmed); err == nil {
		return decoded, nil
	}
	return nil, fmt.Errorf("vapid key must be base64url encoded")
}

// vapidKeyPairMatches reports whether the public P-256 point is derived from
// the private scalar. Passing a mismatched pair would make every push signed
// with the private key fail the push service's VAPID signature check.
func vapidKeyPairMatches(publicKeyRaw, privateKeyRaw []byte) bool {
	if len(publicKeyRaw) != 65 || len(privateKeyRaw) != 32 {
		return false
	}
	x, y := elliptic.P256().ScalarBaseMult(privateKeyRaw)
	derived := elliptic.Marshal(elliptic.P256(), x, y)
	return bytes.Equal(derived, publicKeyRaw)
}

// normalizeVAPIDSubject returns the subscriber value in the exact form the
// webpush-go dependency expects: an https: URL, or a bare e-mail address that
// the dependency will prefix with "mailto:". A configuration value written as
// "mailto:..." is normalized to the bare address so the dependency never emits
// a doubled "mailto:mailto:..." sub claim.
func normalizeVAPIDSubject(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", errors.New("vapid subject is required")
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", errors.New("vapid subject is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err == nil && parsed.Scheme != "" {
		switch strings.ToLower(parsed.Scheme) {
		case "https":
			if parsed.Host == "" || parsed.User != nil || parsed.Fragment != "" {
				return "", errors.New("vapid https subject must be a host URL without credentials")
			}
			return parsed.String(), nil
		case "mailto":
			if parsed.Opaque == "" {
				return "", errors.New("vapid mailto subject is missing an address")
			}
			return normalizeVAPIDEmail(parsed.Opaque)
		default:
			return "", errors.New("vapid subject must be a mailto: or https: URL")
		}
	}
	return normalizeVAPIDEmail(trimmed)
}

func normalizeVAPIDEmail(value string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(value))
	if email == "" {
		return "", errors.New("vapid mailto subject is missing an address")
	}
	if strings.ContainsAny(email, " \t\r\n") {
		return "", errors.New("vapid mailto subject is invalid")
	}
	local, _, found := strings.Cut(email, "@")
	if !found || local == "" || strings.Contains(local, ":") {
		// A bare address must not carry a scheme (for example the doubled
		// "mailto:mailto:admin@example.com" form).
		return "", errors.New("vapid mailto subject is invalid")
	}
	address, err := mail.ParseAddress(email)
	if err != nil || strings.ToLower(address.Address) != email {
		return "", errors.New("vapid mailto subject is not a valid e-mail address")
	}
	return email, nil
}
