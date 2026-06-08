package cloud

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

type deviceStore struct {
	mu      sync.Mutex
	db      *sql.DB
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

func newDeviceStore(dbPath string) (*deviceStore, error) {
	store := &deviceStore{devices: make(map[string]*Device)}
	if dbPath == "" {
		return store, nil
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	store.db = db
	if err := store.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	if err := store.load(); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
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

	if err := s.insert(device); err != nil {
		return nil, "", err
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
	if err := s.persistRevoked(id); err != nil {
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

func (s *deviceStore) migrate() error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec(`
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
)`)
	return err
}

func (s *deviceStore) load() error {
	if s.db == nil {
		return nil
	}
	rows, err := s.db.Query("SELECT id, name, token, revoked, created_at FROM devices")
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var device Device
		var revoked int
		var createdAt string
		if err := rows.Scan(&device.ID, &device.Name, &device.Token, &revoked, &createdAt); err != nil {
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
		"INSERT INTO devices (id, name, token, revoked, created_at) VALUES (?, ?, ?, ?, ?)",
		device.ID,
		device.Name,
		device.Token,
		boolInt(device.Revoked),
		device.CreatedAt.Format(time.RFC3339Nano),
	)
	return err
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
