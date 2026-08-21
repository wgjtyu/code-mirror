//go:build windows

package agent

import (
	"fmt"
	"os"

	"golang.org/x/sys/windows"
)

func piWorkspaceIdentity(file *os.File, fileInfo os.FileInfo) (string, error) {
	if file == nil || fileInfo == nil || !fileInfo.IsDir() {
		return "", fmt.Errorf("workspace identity unavailable")
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return "", err
	}
	return fmt.Sprintf("windows:%d:%d:%d", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow), nil
}
