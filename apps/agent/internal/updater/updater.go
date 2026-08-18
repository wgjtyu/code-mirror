package updater

import (
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

func Run(oldExe string, newExe string, pid int) {
	logFile := setupLog(oldExe)
	defer logFile.Close()
	logger := log.New(logFile, "", log.LstdFlags)

	deadline := time.Now().Add(30 * time.Second)
	for processExists(pid) && time.Now().Before(deadline) {
		time.Sleep(800 * time.Millisecond)
	}

	var lastErr error
	for i := 0; i < 10; i++ {
		if _, err := os.Stat(oldExe); err == nil {
			if err := os.Remove(oldExe); err != nil {
				lastErr = err
				time.Sleep(time.Second)
				continue
			}
		}
		if err := os.Rename(newExe, oldExe); err != nil {
			lastErr = err
			time.Sleep(time.Second)
			continue
		}
		lastErr = nil
		break
	}
	if lastErr != nil {
		logger.Printf("replace failed: %v", lastErr)
		return
	}

	if err := exec.Command(oldExe).Start(); err != nil {
		logger.Printf("restart failed: %v", err)
	}
}

// spawnUpdater starts the updater binary. It is a package-level var so tests
// can inject a fake that records the call without spawning a real process.
var spawnUpdater = func(updaterPath, self, newPath string, pid int) error {
	cmd := exec.Command(updaterPath, "--update", self, newPath, strconv.Itoa(pid))
	return cmd.Start()
}

func StartReplacement(newPath string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	updaterPath := filepath.Join(os.TempDir(), updaterName())
	if err := copyFile(self, updaterPath); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(updaterPath, 0o755); err != nil {
			return err
		}
	}

	if err := spawnUpdater(updaterPath, self, newPath, os.Getpid()); err != nil {
		return err
	}
	// Do NOT os.Exit(0) here: the caller (DesktopApp.checkUpdate) triggers a
	// graceful Wails shutdown so OnShutdown stops the router and reaps the
	// bundled Node child before the process exits. See ADR-0054.
	return nil
}

func updaterName() string {
	if runtime.GOOS == "windows" {
		return "code-mirror-agent-updater.exe"
	}
	return "code-mirror-agent-updater"
}

func copyFile(src string, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Close()
}

func setupLog(exePath string) *os.File {
	path := filepath.Join(filepath.Dir(exePath), "agent-updater.log")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o666)
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		return os.Stderr
	}
	return file
}
