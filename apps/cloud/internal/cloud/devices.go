package cloud

import (
	"fmt"
	"sync"
	"time"
)

type deviceStore struct {
	mu      sync.Mutex
	devices map[string]*Device
}

type Device struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Token     string    `json:"-"`
	Revoked   bool      `json:"revoked"`
	Online    bool      `json:"online"`
	CreatedAt time.Time `json:"createdAt"`
}

type createDeviceRequest struct {
	Name string `json:"name"`
}

type createDeviceResponse struct {
	Device Device `json:"device"`
	Token  string `json:"token"`
}

func newDeviceStore() *deviceStore {
	return &deviceStore{devices: make(map[string]*Device)}
}

func (s *deviceStore) list() []Device {
	s.mu.Lock()
	defer s.mu.Unlock()

	devices := make([]Device, 0, len(s.devices))
	for _, device := range s.devices {
		devices = append(devices, publicDevice(device))
	}
	return devices
}

func (s *deviceStore) create(name string) (*Device, string, error) {
	if name == "" {
		return nil, "", fmt.Errorf("device name is required")
	}

	id, err := randomToken()
	if err != nil {
		return nil, "", err
	}
	token, err := randomToken()
	if err != nil {
		return nil, "", err
	}

	device := &Device{
		ID:        "dev_" + id[:16],
		Name:      name,
		Token:     token,
		CreatedAt: time.Now().UTC(),
	}

	s.mu.Lock()
	s.devices[device.ID] = device
	s.mu.Unlock()
	return device, token, nil
}

func (s *deviceStore) revoke(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	device, ok := s.devices[id]
	if !ok {
		return false
	}
	device.Revoked = true
	device.Online = false
	device.Token = ""
	return true
}

func (s *deviceStore) authenticate(id string, token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	device, ok := s.devices[id]
	return ok && !device.Revoked && device.Token == token && token != ""
}

func (s *deviceStore) setOnline(id string, online bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	device, ok := s.devices[id]
	if !ok || device.Revoked {
		return
	}
	device.Online = online
}

func publicDevice(device *Device) Device {
	return Device{
		ID:        device.ID,
		Name:      device.Name,
		Revoked:   device.Revoked,
		Online:    device.Online,
		CreatedAt: device.CreatedAt,
	}
}
