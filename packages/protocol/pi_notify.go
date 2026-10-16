package protocol

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// PiNotifyKind 标识 Agent 主动上报的 Pi 通知事件类型（ADR-0099）。
type PiNotifyKind string

const (
	// PiNotifyCompleted 表示一次运行从 busy 变为 idle。
	PiNotifyCompleted PiNotifyKind = "completed"
	// PiNotifyApprovalPending 表示出现新的待审批条目。
	PiNotifyApprovalPending PiNotifyKind = "approval_pending"
	// PiNotifyClientLeft 表示一个直连租约死亡（ICE 断开或对端关闭）。
	PiNotifyClientLeft PiNotifyKind = "client_left"
)

const (
	// MaxPiNotifyBodyBytes 限定一条通知事件的整体大小。
	MaxPiNotifyBodyBytes = 16 << 10
	// MaxPiNotifyLiveLeases 限定事件里携带的活跃租约数量。
	MaxPiNotifyLiveLeases = 16
	// MaxPiNotifyLeaseIDBytes 限定租约 id 的长度。
	MaxPiNotifyLeaseIDBytes = 128
)

// PiNotifyEvent 是 Agent 经隧道主动上报的 Pi 通知事件（ADR-0099）。它不经
// 事件订阅通道，Cloud 收到后自行做 presence 判定与推送决策。除 Kind 与
// OccurredAt 外，各字段按类型使用：
//   - completed / approval_pending：NativeSessionID、Cwd 必填，Epoch、Sequence
//     取自触发事件，ActorLeaseID 记录该会话最后一次直连提示的租约，
//     LiveLeaseIDs 记录事件发生时活跃的直连租约；
//   - approval_pending 另带 ApprovalID；
//   - client_left 只带 LeaseID（死亡的租约）。
type PiNotifyEvent struct {
	Kind            PiNotifyKind `json:"kind"`
	NativeSessionID string       `json:"nativeSessionId,omitempty"`
	Cwd             string       `json:"cwd,omitempty"`
	OccurredAt      string       `json:"occurredAt"`
	Epoch           string       `json:"epoch,omitempty"`
	Sequence        uint64       `json:"sequence,omitempty"`
	ApprovalID      string       `json:"approvalId,omitempty"`
	ActorLeaseID    string       `json:"actorLeaseId,omitempty"`
	LiveLeaseIDs    []string     `json:"liveLeaseIds,omitempty"`
	LeaseID         string       `json:"leaseId,omitempty"`
}

// Validate 拒绝任何形状不合法的事件。Cloud 对隧道输入一律先校验再使用。
func (e PiNotifyEvent) Validate() error {
	switch e.Kind {
	case PiNotifyCompleted, PiNotifyApprovalPending:
		if err := validatePiApprovalSessionID(e.NativeSessionID); err != nil {
			return err
		}
		if e.Cwd == "" || len(e.Cwd) > MaxPiApprovalIndexCWDBytes || !utf8.ValidString(e.Cwd) || strings.ContainsRune(e.Cwd, '\x00') || !isCleanWirePath(e.Cwd) {
			return errors.New("invalid pi notify cwd")
		}
		if e.LeaseID != "" {
			return errors.New("pi notify client fields must be empty")
		}
		if e.Kind == PiNotifyApprovalPending {
			if e.ApprovalID == "" || len(e.ApprovalID) > MaxPiApprovalIDBytes {
				return errors.New("invalid pi notify approval id")
			}
		} else if e.ApprovalID != "" {
			return errors.New("pi notify completed must not carry an approval id")
		}
	case PiNotifyClientLeft:
		if e.LeaseID == "" || len(e.LeaseID) > MaxPiNotifyLeaseIDBytes {
			return errors.New("invalid pi notify lease id")
		}
		if e.NativeSessionID != "" || e.Cwd != "" || e.ApprovalID != "" || e.ActorLeaseID != "" || e.Epoch != "" || e.Sequence != 0 {
			return errors.New("pi notify client_left carries session fields")
		}
	default:
		return fmt.Errorf("unknown pi notify kind %q", string(e.Kind))
	}
	if err := validatePiNotifyLeaseID(e.ActorLeaseID); err != nil {
		return err
	}
	if len(e.LiveLeaseIDs) > MaxPiNotifyLiveLeases {
		return errors.New("too many pi notify live leases")
	}
	for _, id := range e.LiveLeaseIDs {
		if err := validatePiNotifyLeaseID(id); err != nil {
			return err
		}
	}
	if e.OccurredAt == "" {
		return errors.New("pi notify occurredAt is required")
	}
	if _, err := time.Parse(time.RFC3339Nano, e.OccurredAt); err != nil {
		return errors.New("invalid pi notify occurredAt")
	}
	return nil
}

func validatePiNotifyLeaseID(id string) error {
	if id == "" {
		return nil
	}
	if len(id) > MaxPiNotifyLeaseIDBytes || !utf8.ValidString(id) || strings.ContainsRune(id, '\x00') {
		return errors.New("invalid pi notify lease id")
	}
	return nil
}
