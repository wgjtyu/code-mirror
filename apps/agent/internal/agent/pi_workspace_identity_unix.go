//go:build !windows

package agent

import (
	"errors"
	"fmt"
	"os"
	"reflect"
)

func piWorkspaceIdentity(file *os.File, info os.FileInfo) (string, error) {
	if file == nil || info == nil || !info.IsDir() {
		return "", errors.New("workspace identity unavailable")
	}
	stat := reflect.Indirect(reflect.ValueOf(info.Sys()))
	if !stat.IsValid() || stat.Kind() != reflect.Struct {
		return "", errors.New("workspace identity unavailable")
	}
	device, inode := stat.FieldByName("Dev"), stat.FieldByName("Ino")
	if !device.IsValid() || !inode.IsValid() || !device.CanInterface() || !inode.CanInterface() {
		return "", errors.New("workspace identity unavailable")
	}
	return fmt.Sprintf("unix:%v:%v", device.Interface(), inode.Interface()), nil
}
