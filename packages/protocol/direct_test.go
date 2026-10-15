package protocol

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

func TestDirectAccessScopeValidate(t *testing.T) {
	now := time.Date(2026, 7, 31, 12, 0, 0, 0, time.UTC)
	for _, scope := range []DirectAccessScope{
		{FullDevice: true, ReadOnly: true, ExpiresAt: now.Add(time.Minute)},
		// A writable scope is valid: ReadOnly selects the authorized level, not
		// whether the lease is acceptable (ADR-0094).
		{FullDevice: true, ReadOnly: false, ExpiresAt: now.Add(time.Minute)},
	} {
		if err := scope.Validate(now); err != nil {
			t.Fatalf("valid scope: %v", err)
		}
	}
	for _, scope := range []DirectAccessScope{
		{ReadOnly: true, ExpiresAt: now.Add(time.Minute)},
		{ReadOnly: false, ExpiresAt: now.Add(time.Minute)},
		{FullDevice: true, ReadOnly: true, ExpiresAt: now},
		{FullDevice: true, ReadOnly: true},
	} {
		if err := scope.Validate(now); err == nil {
			t.Fatal("invalid scope was accepted")
		}
	}
}

func TestDirectAccessScopeWritesAllowed(t *testing.T) {
	if !(DirectAccessScope{ReadOnly: false}).WritesAllowed() {
		t.Fatal("a writable scope must allow writes")
	}
	if (DirectAccessScope{ReadOnly: true}).WritesAllowed() {
		t.Fatal("a read-only scope must not allow writes")
	}
}

func TestDirectFrameChunkReassembly(t *testing.T) {
	plain := bytes.Repeat([]byte("direct response "), 5000)
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	if _, err := writer.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	var reassembled bytes.Buffer
	for offset, index := 0, uint32(0); offset < compressed.Len(); index++ {
		end := offset + MaxDirectFramePayload
		if end > compressed.Len() {
			end = compressed.Len()
		}
		frame, err := MarshalDirectFrame(DirectFrameHeader{Version: DirectProtocolVersion, Kind: DirectFrameResponse, Final: end == compressed.Len(), StreamID: 9, ChunkIndex: index, TotalCompressedSize: uint32(compressed.Len())}, compressed.Bytes()[offset:end])
		if err != nil {
			t.Fatal(err)
		}
		header, payload, err := ParseDirectFrame(frame)
		if err != nil || header.ChunkIndex != index || header.Final != (end == compressed.Len()) {
			t.Fatalf("invalid chunk %d: %#v %v", index, header, err)
		}
		reassembled.Write(payload)
		offset = end
	}
	reader, err := gzip.NewReader(&reassembled)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(got, plain) {
		t.Fatalf("reassembled payload mismatch: %v", err)
	}
}

func TestDirectFrameRoundTrip(t *testing.T) {
	header := DirectFrameHeader{Version: DirectProtocolVersion, Kind: DirectFrameResponse, Final: true, StreamID: 42, ChunkIndex: 3, TotalCompressedSize: 100}
	frame, err := MarshalDirectFrame(header, []byte("payload"))
	if err != nil {
		t.Fatalf("marshal frame: %v", err)
	}
	gotHeader, payload, err := ParseDirectFrame(frame)
	if err != nil {
		t.Fatalf("parse frame: %v", err)
	}
	if gotHeader != header || !bytes.Equal(payload, []byte("payload")) {
		t.Fatalf("got header %#v payload %q", gotHeader, payload)
	}
}

func TestDirectFrameHeaderFixture(t *testing.T) {
	fixture := []byte{1, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 42, 0, 0, 0, 3, 0, 0, 0, 100}
	header, err := ParseDirectFrameHeader(fixture)
	if err != nil {
		t.Fatal(err)
	}
	want := DirectFrameHeader{Version: 1, Kind: DirectFrameEvent, Final: true, StreamID: 42, ChunkIndex: 3, TotalCompressedSize: 100}
	if header != want {
		t.Fatalf("fixture = %#v, want %#v", header, want)
	}
}

func TestDirectFrameRejectsInvalidInput(t *testing.T) {
	valid := DirectFrameHeader{Version: DirectProtocolVersion, Kind: DirectFrameEvent, StreamID: 1, TotalCompressedSize: 1}
	for _, header := range []DirectFrameHeader{
		{Version: 2, Kind: DirectFrameEvent, StreamID: 1, TotalCompressedSize: 1},
		{Version: DirectProtocolVersion, Kind: 3, StreamID: 1, TotalCompressedSize: 1},
		{Version: DirectProtocolVersion, Kind: DirectFrameEvent, TotalCompressedSize: 1},
		{Version: DirectProtocolVersion, Kind: DirectFrameEvent, StreamID: 1, TotalCompressedSize: MaxSerializedEnvelope + 1},
	} {
		if _, err := header.MarshalBinary(); err == nil {
			t.Fatal("invalid header was accepted")
		}
	}
	encoded, err := valid.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	encoded[2] = 2
	if _, err := ParseDirectFrameHeader(encoded); err == nil {
		t.Fatal("unknown flags were accepted")
	}
	if _, err := MarshalDirectFrame(valid, make([]byte, MaxDirectFramePayload+1)); err == nil {
		t.Fatal("oversized payload was accepted")
	}
}

func TestValidateSTUNURLs(t *testing.T) {
	if err := ValidateSTUNURLs([]string{"stun:stun.example.test:3478", "stuns://stun.example.test:5349"}); err != nil {
		t.Fatalf("valid STUN URLs: %v", err)
	}
	for _, value := range []string{"turn:relay.example.test", "turns://relay.example.test", "https://example.test", "stun:"} {
		if err := ValidateSTUNURLs([]string{value}); err == nil || !strings.Contains(err.Error(), "invalid STUN URL") {
			t.Fatalf("%q should be rejected, got %v", value, err)
		}
	}
}

func TestValidateDirectSTUNURLs(t *testing.T) {
	valid := []string{"stun:stun.one.example.test:3478", "stuns://stun.two.example.test:5349", "stun:stun.three.example.test"}
	if err := ValidateDirectSTUNURLs(valid); err != nil {
		t.Fatalf("valid direct STUN URLs: %v", err)
	}
	if err := ValidateDirectSTUNURLs(nil); err != nil {
		t.Fatalf("an empty list is the disabled state: %v", err)
	}
	if err := ValidateDirectSTUNURLs([]string{"stun:stun.one.example.test:3478", "STUN:STUN.ONE.EXAMPLE.TEST:3478"}); err == nil {
		t.Fatal("case-insensitive duplicates were accepted")
	}
	if err := ValidateDirectSTUNURLs([]string{" stun:stun.one.example.test:3478"}); err == nil {
		t.Fatal("a padded URL was accepted")
	}
	for _, value := range []string{"turn:relay.example.test:3478", "turns://relay.example.test:5349", "stun:user:secret@stun.example.test:3478"} {
		if err := ValidateDirectSTUNURLs([]string{value}); err == nil {
			t.Fatalf("%q should be rejected", value)
		}
	}
	over := make([]string, 0, MaxDirectSTUNURLs+1)
	for i := 0; i <= MaxDirectSTUNURLs; i++ {
		over = append(over, fmt.Sprintf("stun:stun-%d.example.test:3478", i))
	}
	if err := ValidateDirectSTUNURLs(over); err == nil {
		t.Fatalf("%d URLs should exceed the limit", len(over))
	}
}

func TestValidateDirectSDP(t *testing.T) {
	valid := "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\na=candidate:1 1 UDP 1 127.0.0.1 9 typ host\r\n"
	if err := ValidateDirectSDP(valid); err != nil {
		t.Fatalf("valid SDP: %v", err)
	}
	for _, sdp := range []string{
		"v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
		strings.Replace(valid, "v=0", "v=1", 1),
		strings.Replace(valid, "typ host", "  TyP\tReLaY", 1),
		strings.Replace(valid, "typ host", "typ unknown", 1),
		strings.Replace(valid, "typ host", "type host", 1),
		strings.Replace(valid, "a=sctp-port:5000\r\n", "", 1),
		strings.Replace(valid, "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", "a=sctp-port:5000\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", 1),
		strings.Replace(valid, "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", "a=candidate:1 1 UDP 1 127.0.0.1 9 typ host\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", 1),
		valid + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n",
		strings.Replace(valid, "m=application", "m=video", 1),
		strings.Replace(valid, "m=application 9", "m=application 0", 1),
		strings.Replace(valid, "a=sctp-port:5000", "a=inactive\r\na=sctp-port:5000", 1),
	} {
		if err := ValidateDirectSDP(sdp); err == nil {
			t.Fatalf("invalid SDP accepted: %q", sdp)
		}
	}
}
