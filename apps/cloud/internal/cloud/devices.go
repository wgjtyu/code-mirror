package cloud

import (
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"time"

	"code-mirror/packages/protocol"
)

var (
	ErrDeviceNotFound = errors.New("device not found")
	ErrDeviceStore    = errors.New("device store failure")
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
	AccessRole  string    `json:"accessRole,omitempty"`
	BackendKind string    `json:"backendKind,omitempty"`
	Revoked     bool      `json:"revoked"`
	Online      bool      `json:"online"`
	CreatedAt   time.Time `json:"createdAt"`
}

type createDeviceRequest struct {
	Name        string `json:"name"`
	BackendKind string `json:"backendKind,omitempty"`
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

func (s *deviceStore) list(user User, sharedDeviceRoles map[string]string) []Device {
	s.mu.Lock()
	defer s.mu.Unlock()

	devices := make([]Device, 0, len(s.devices))
	for _, device := range s.devices {
		accessRole := deviceAccessRole(user, device, sharedDeviceRoles[device.ID])
		if accessRole == "" {
			continue
		}
		public := publicDevice(device)
		public.AccessRole = accessRole
		devices = append(devices, public)
	}
	return devices
}

func (s *deviceStore) create(ownerUserID string, name string) (*Device, string, error) {
	return s.createWithBackendKind(ownerUserID, name, "")
}

func (s *deviceStore) createWithBackendKind(ownerUserID string, name string, backendKind string) (*Device, string, error) {
	if name == "" {
		return nil, "", fmt.Errorf("device name is required")
	}
	kind, err := validateBackendKind(backendKind)
	if err != nil {
		return nil, "", err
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
		BackendKind: kind,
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

func (s *deviceStore) revoke(user User, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	device, ok := s.devices[id]
	if !ok || !s.canManageLocked(user, device) {
		return ErrDeviceNotFound
	}
	if err := s.persistRevoked(id); err != nil {
		return fmt.Errorf("%w: %v", ErrDeviceStore, err)
	}
	device.Revoked = true
	device.Online = false
	device.Token = ""
	return nil
}

func (s *deviceStore) rotate(user User, id string) (Device, string, error) {
	token, err := randomToken()
	if err != nil {
		return Device{}, "", fmt.Errorf("%w: %v", ErrDeviceStore, err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	if !ok || !s.canManageLocked(user, device) {
		return Device{}, "", ErrDeviceNotFound
	}
	if s.db != nil {
		result, err := s.db.Exec("UPDATE devices SET token = ?, revoked = 0 WHERE id = ?", token, id)
		if err != nil {
			return Device{}, "", fmt.Errorf("%w: %v", ErrDeviceStore, err)
		}
		if affected, err := result.RowsAffected(); err != nil || affected != 1 {
			return Device{}, "", ErrDeviceStore
		}
	}
	device.Token = token
	device.Revoked = false
	device.Online = false
	return publicDevice(device), token, nil
}

func (s *deviceStore) delete(user User, id string) ([]ResourceGrant, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	if !ok || !s.canManageLocked(user, device) {
		return nil, ErrDeviceNotFound
	}
	grants, err := deleteDeviceRows(s.db, id)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDeviceStore, err)
	}
	// Owners need the same cleanup signal even when they have no explicit grant.
	if device.OwnerUserID != "" {
		grants = append(grants, ResourceGrant{ResourceType: resourceTypeDevice, ResourceID: id, UserID: device.OwnerUserID})
	}
	delete(s.devices, id)
	return grants, nil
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

func (s *deviceStore) canManageLocked(user User, device *Device) bool {
	return user.Role == "admin" || (device.OwnerUserID != "" && user.ID != "" && device.OwnerUserID == user.ID)
}

func (s *deviceStore) active(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	device := s.devices[id]
	return device != nil && !device.Revoked
}

// deviceOwnerMatches returns whether the device's current owner user ID
// equals the supplied user ID. Used to authorize a tombstone retry against
// the durable device_owner_user_id snapshot recorded at delete time.
func (s *deviceStore) deviceOwnerMatches(deviceID string, userID string) bool {
	if deviceID == "" || userID == "" {
		return false
	}
	return s.ownerUserID(deviceID) == userID
}

func (s *deviceStore) exists(id string) bool {
	s.mu.Lock()
	_, exists := s.devices[id]
	db := s.db
	s.mu.Unlock()
	if !exists || db == nil {
		return exists
	}
	var count int
	return db.QueryRow("SELECT COUNT(*) FROM devices WHERE id = ?", id).Scan(&count) == nil && count == 1
}

func (s *deviceStore) ownerUserID(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	if !ok {
		return ""
	}
	return device.OwnerUserID
}

func (s *deviceStore) backendKind(id string) protocol.BackendKind {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[id]
	if !ok {
		return ""
	}
	return protocol.BackendKind(device.BackendKind)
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
		BackendKind: device.BackendKind,
		Revoked:     device.Revoked,
		Online:      device.Online,
		CreatedAt:   device.CreatedAt,
	}
}

func (s *deviceStore) load() error {
	if s.db == nil {
		return nil
	}
	rows, err := s.db.Query("SELECT id, name, token, COALESCE(owner_user_id, ''), COALESCE(backend_kind, ''), revoked, created_at FROM devices")
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var device Device
		var backendKind string
		var revoked int
		var createdAt string
		if err := rows.Scan(&device.ID, &device.Name, &device.Token, &device.OwnerUserID, &backendKind, &revoked, &createdAt); err != nil {
			return err
		}
		kind, err := validateBackendKind(backendKind)
		if err != nil {
			return fmt.Errorf("device %s: %w", device.ID, err)
		}
		device.BackendKind = kind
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
		"INSERT INTO devices (id, name, token, owner_user_id, backend_kind, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		device.ID,
		device.Name,
		device.Token,
		nullString(device.OwnerUserID),
		device.BackendKind,
		boolInt(device.Revoked),
		device.CreatedAt.Format(time.RFC3339Nano),
	)
	return err
}

func validateBackendKind(backendKind string) (string, error) {
	if backendKind == "" {
		return string(protocol.BackendKindOpencode), nil
	}
	kind := protocol.BackendKind(backendKind)
	if !protocol.IsValidBackendKind(kind) {
		return "", fmt.Errorf("invalid backend kind %q", backendKind)
	}
	return string(kind), nil
}

func canAccessDevice(user User, device *Device, shared bool) bool {
	grantRole := ""
	if shared {
		grantRole = resourceRoleViewer
	}
	return deviceAccessRole(user, device, grantRole) != ""
}

func deviceAccessRole(user User, device *Device, grantRole string) string {
	if device == nil {
		return ""
	}
	if user.Role == "admin" {
		return "owner"
	}
	if device.OwnerUserID == "" {
		return "owner"
	}
	if user.ID != "" && device.OwnerUserID == user.ID {
		return "owner"
	}
	if grantRole == resourceRoleOperator || grantRole == resourceRoleViewer {
		return grantRole
	}
	return ""
}

func (s *deviceStore) persistRevoked(id string) error {
	if s.db == nil {
		return nil
	}
	result, err := s.db.Exec("UPDATE devices SET revoked = 1, token = '' WHERE id = ?", id)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil || affected != 1 {
		return ErrDeviceStore
	}
	return nil
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
