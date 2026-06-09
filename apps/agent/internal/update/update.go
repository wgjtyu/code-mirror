package update

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

type IncrementalInfo struct {
	Link string `json:"link"`
	Sha1 string `json:"sha1"`
}

type VersionInfo struct {
	Version     string                                `json:"version"`
	DownloadURL map[string]string                     `json:"downloadUrl"`
	Sha1        map[string]string                     `json:"sha1"`
	Incremental map[string]map[string]IncrementalInfo `json:"incremental"`
}

type Progress struct {
	Stage      string  `json:"stage"`
	Downloaded int64   `json:"downloaded"`
	Total      int64   `json:"total"`
	Percent    float64 `json:"percent"`
	Speed      int64   `json:"speed"`
	Error      string  `json:"error,omitempty"`
}

type Service struct {
	client          *http.Client
	platform        string
	currentVersion  string
	fullURL         string
	expectedSha1    string
	incrementalInfo *IncrementalInfo
}

func NewService() *Service {
	return &Service{client: http.DefaultClient}
}

func (s *Service) Check(ctx context.Context, updateURL string, currentVersion string) (bool, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, updateURL, nil)
	if err != nil {
		return false, err
	}
	response, err := s.client.Do(request)
	if err != nil {
		return false, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return false, fmt.Errorf("update metadata returned %s", response.Status)
	}

	var version VersionInfo
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&version); err != nil {
		return false, err
	}

	platform := runtime.GOOS + "_" + runtime.GOARCH
	s.platform = platform
	s.currentVersion = currentVersion
	s.fullURL = version.DownloadURL[platform]
	s.expectedSha1 = version.Sha1[platform]
	s.incrementalInfo = nil
	if incrementals, ok := version.Incremental[platform]; ok {
		if incremental, ok := incrementals[currentVersion]; ok {
			s.incrementalInfo = &incremental
		}
	}

	return version.Version != "" && version.Version != currentVersion && s.fullURL != "", nil
}

func (s *Service) Download(ctx context.Context, progress func(Progress)) (string, error) {
	if s.fullURL == "" {
		return "", fmt.Errorf("download URL is empty")
	}
	executable, err := os.Executable()
	if err != nil {
		return "", err
	}
	execDir := filepath.Dir(executable)
	newPath := filepath.Join(execDir, fmt.Sprintf("code-mirror-agent-update-%d", time.Now().Unix()))
	if runtime.GOOS == "windows" {
		newPath += ".exe"
	}

	if s.incrementalInfo != nil {
		patched, err := s.downloadIncremental(ctx, executable, newPath, progress)
		if err == nil {
			return patched, nil
		}
		if progress != nil {
			progress(Progress{Stage: "downloading", Error: "incremental update failed; falling back to full package"})
		}
	}
	return s.downloadFull(ctx, newPath, progress)
}

func (s *Service) downloadIncremental(ctx context.Context, oldExecutable string, newPath string, progress func(Progress)) (string, error) {
	patchPath := newPath + ".patch"
	defer os.Remove(patchPath)
	if err := s.downloadFile(ctx, s.incrementalInfo.Link, patchPath, progress, "downloading_patch"); err != nil {
		return "", err
	}
	if s.incrementalInfo.Sha1 != "" {
		sha1, err := fileSha1(patchPath)
		if err != nil {
			return "", err
		}
		if sha1 != s.incrementalInfo.Sha1 {
			return "", fmt.Errorf("patch SHA1 mismatch")
		}
	}
	if progress != nil {
		progress(Progress{Stage: "patching", Percent: 50})
	}
	if err := BsPatchFile(oldExecutable, patchPath, newPath); err != nil {
		return "", err
	}
	if err := s.verifyFull(newPath); err != nil {
		return "", err
	}
	if progress != nil {
		progress(Progress{Stage: "completed", Percent: 100})
	}
	return newPath, nil
}

func (s *Service) downloadFull(ctx context.Context, newPath string, progress func(Progress)) (string, error) {
	if err := s.downloadFile(ctx, s.fullURL, newPath, progress, "downloading"); err != nil {
		return "", err
	}
	if err := s.verifyFull(newPath); err != nil {
		_ = os.Remove(newPath)
		return "", err
	}
	if progress != nil {
		progress(Progress{Stage: "completed", Percent: 100})
	}
	return newPath, nil
}

func (s *Service) verifyFull(path string) error {
	if s.expectedSha1 == "" {
		return nil
	}
	actual, err := fileSha1(path)
	if err != nil {
		return err
	}
	if actual != s.expectedSha1 {
		return fmt.Errorf("SHA1 mismatch: expected %s got %s", s.expectedSha1, actual)
	}
	return nil
}

func (s *Service) downloadFile(ctx context.Context, url string, path string, progress func(Progress), stage string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("download returned %s", response.Status)
	}

	out, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	defer out.Close()

	var downloaded int64
	started := time.Now()
	buf := make([]byte, 128*1024)
	for {
		n, readErr := response.Body.Read(buf)
		if n > 0 {
			if _, err := out.Write(buf[:n]); err != nil {
				return err
			}
			downloaded += int64(n)
			if progress != nil {
				progress(downloadProgress(stage, downloaded, response.ContentLength, started))
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func downloadProgress(stage string, downloaded int64, total int64, started time.Time) Progress {
	percent := float64(0)
	if total > 0 {
		percent = float64(downloaded) / float64(total) * 100
	}
	elapsed := time.Since(started).Seconds()
	speed := int64(0)
	if elapsed > 0 {
		speed = int64(float64(downloaded) / elapsed)
	}
	return Progress{Stage: stage, Downloaded: downloaded, Total: total, Percent: percent, Speed: speed}
}

func fileSha1(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha1.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}
