package cloud

import (
	"database/sql"
	"fmt"
	"sync"
	"time"
)

type deviceStore struct {
	mu      sync.Mutex
	db      *sql.DB
	devices map[string]*Device
}

type Device struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Token       string    `json:"-"`
	OwnerUserID string    `json:"ownerUserId,omitempty"`
	Revoked     bool      `json:"revoked"`
	Online      bool      `json:"online"`
	CreatedAt   time.Time `json:"createdAt"`
}

type createDeviceRequest struct {
	Name string `json:"name"`
}

type createDeviceResponse struct {
	Device Device `json:"device"`
	Token  string `json:"token"`
}

func newDeviceStore(db *sql.DB) (*deviceStore, error) {
	store := &deviceStore{db: db, devices: make(map[string]*Device)}
	if err := store.load(); err != nil {
		return nil, err
	}
	return store, nil
}

func (s *deviceStore) list(user User, sharedDeviceIDs map[string]bool) []Device {
	s.mu.Lock()
	defer s.mu.Unlock()

	devices := make([]Device, 0, len(s.devices))
	for _, device := range s.devices {
		if !canAccessDevice(user, device, sharedDeviceIDs[device.ID]) {
			continue
		}
		devices = append(devices, publicDevice(device))
	}
	return devices
}

func (s *deviceStore) create(ownerUserID string, name string) (*Device, string, error) {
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
		ID:          "dev_" + id[:16],
		Name:        name,
		Token:       token,
		OwnerUserID: ownerUserID,
		CreatedAt:   time.Now().UTC(),
	}

	if err := s.insert(device); err != nil {
		return nil, "", err
	}

	s.mu.Lock()
	s.devices[device.ID] = device
	s.mu.Unlock()
	return device, token, nil
}

func (s *deviceStore) revoke(user User, id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	device, ok := s.devices[id]
	if !ok || !canAccessDevice(user, device, false) {
		return false
	}
	if err := s.persistRevoked(id); err != nil {
		return false
	}
	device.Revoked = true
	device.Online = false
	device.Token = ""
	return true
}

func (s *deviceStore) canAccess(user User, id string, shared bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	return ok && canAccessDevice(user, device, shared)
}

func (s *deviceStore) owns(user User, id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	return ok && (user.Role == "admin" || device.OwnerUserID == "" || (user.ID != "" && device.OwnerUserID == user.ID))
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
		ID:          device.ID,
		Name:        device.Name,
		OwnerUserID: device.OwnerUserID,
		Revoked:     device.Revoked,
		Online:      device.Online,
		CreatedAt:   device.CreatedAt,
	}
}

func (s *deviceStore) load() error {
	if s.db == nil {
		return nil
	}
	rows, err := s.db.Query("SELECT id, name, token, COALESCE(owner_user_id, ''), revoked, created_at FROM devices")
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var device Device
		var revoked int
		var createdAt string
		if err := rows.Scan(&device.ID, &device.Name, &device.Token, &device.OwnerUserID, &revoked, &createdAt); err != nil {
			return err
		}
		device.Revoked = revoked != 0
		parsed, err := time.Parse(time.RFC3339Nano, createdAt)
		if err != nil {
			return err
		}
		device.CreatedAt = parsed
		s.devices[device.ID] = &device
	}
	return rows.Err()
}

func (s *deviceStore) insert(device *Device) error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec(
		"INSERT INTO devices (id, name, token, owner_user_id, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		device.ID,
		device.Name,
		device.Token,
		nullString(device.OwnerUserID),
		boolInt(device.Revoked),
		device.CreatedAt.Format(time.RFC3339Nano),
	)
	return err
}

func canAccessDevice(user User, device *Device, shared bool) bool {
	if device == nil {
		return false
	}
	if user.Role == "admin" {
		return true
	}
	if shared {
		return true
	}
	if device.OwnerUserID == "" {
		return true
	}
	return user.ID != "" && device.OwnerUserID == user.ID
}

func (s *deviceStore) persistRevoked(id string) error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec("UPDATE devices SET revoked = 1, token = '' WHERE id = ?", id)
	return err
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
