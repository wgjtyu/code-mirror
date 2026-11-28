package protocol

// SessionCatalog is a preference-blind, compact root-session listing for one project.
type SessionCatalog struct {
	Sessions  []SessionCatalogCard `json:"sessions"`
	Revision  string               `json:"revision"`
	Truncated bool                 `json:"truncated"`
}

type SessionCatalogCard struct {
	ID               string                `json:"id"`
	ParentID         string                `json:"parentID,omitempty"`
	Title            string                `json:"title,omitempty"`
	Directory        string                `json:"directory,omitempty"`
	ProjectID        string                `json:"projectID,omitempty"`
	Backend          string                `json:"backend,omitempty"`
	UpdatedAt        string                `json:"updatedAt,omitempty"`
	SeenAt           string                `json:"seenAt,omitempty"`
	CreatedAt        string                `json:"createdAt,omitempty"`
	LastActivityAt   string                `json:"lastActivityAt,omitempty"`
	LastActivityTime int64                 `json:"lastActivityTime,omitempty"`
	Cost             *float64              `json:"cost,omitempty"`
	Tokens           *SessionCatalogTokens `json:"tokens,omitempty"`
	Model            *SessionCatalogModel  `json:"model,omitempty"`
	Status           *SessionCatalogStatus `json:"status,omitempty"`
}

type SessionCatalogTokens struct {
	Total     *int64 `json:"total,omitempty"`
	Input     *int64 `json:"input,omitempty"`
	Output    *int64 `json:"output,omitempty"`
	Reasoning *int64 `json:"reasoning,omitempty"`
	Cache     *struct {
		Read  *int64 `json:"read,omitempty"`
		Write *int64 `json:"write,omitempty"`
	} `json:"cache,omitempty"`
}

type SessionCatalogModel struct {
	ID         string `json:"id,omitempty"`
	ProviderID string `json:"providerID,omitempty"`
	Variant    string `json:"variant,omitempty"`
}

type SessionCatalogStatus struct {
	Type    string `json:"type,omitempty"`
	Attempt *int64 `json:"attempt,omitempty"`
	Message string `json:"message,omitempty"`
	Next    *int64 `json:"next,omitempty"`
}
