package agent

import "testing"

func TestTunnelURL(t *testing.T) {
	client := TunnelClient{
		CloudURL: "https://code-mirror.example.com",
		DeviceID: "dev_123",
	}

	url, err := client.tunnelURL()
	if err != nil {
		t.Fatalf("tunnel url: %v", err)
	}
	if url != "wss://code-mirror.example.com/agent/connect?deviceId=dev_123" {
		t.Fatalf("unexpected tunnel url %q", url)
	}
}
