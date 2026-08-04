package cloud

import (
	"embed"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed web/dist
var webDist embed.FS

func (s *Server) handleWeb(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/agent/") || r.URL.Path == "/healthz" {
		http.NotFound(w, r)
		return
	}

	dist, err := fs.Sub(webDist, "web/dist")
	if err != nil {
		http.NotFound(w, r)
		return
	}

	path := strings.TrimPrefix(r.URL.Path, "/")
	if path == "" {
		path = "index.html"
	}
	if _, err := fs.Stat(dist, path); err != nil {
		path = "index.html"
	}
	if path == "sw.js" {
		w.Header().Set("Cache-Control", "no-cache, max-age=0, must-revalidate")
		w.Header().Set("Service-Worker-Allowed", "/")
	}

	http.ServeFileFS(w, r, dist, path)
}
