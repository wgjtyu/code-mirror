package update

import (
	"bytes"
	"compress/bzip2"
	"encoding/binary"
	"fmt"
	"io"
	"os"
)

var bspatchMagic = []byte("BSDIFF40")

func BsPatch(oldData []byte, patch []byte) ([]byte, error) {
	if len(patch) < 32 {
		return nil, fmt.Errorf("patch file too short")
	}
	if !bytes.Equal(patch[:8], bspatchMagic) {
		return nil, fmt.Errorf("invalid patch magic number")
	}

	ctrlLen := readInt64(patch[8:16])
	diffLen := readInt64(patch[16:24])
	newSize := readInt64(patch[24:32])
	if ctrlLen < 0 || diffLen < 0 || newSize < 0 {
		return nil, fmt.Errorf("invalid patch header")
	}
	if int64(len(patch)) < 32+ctrlLen+diffLen {
		return nil, fmt.Errorf("patch file corrupted")
	}

	ctrlReader := bzip2.NewReader(bytes.NewReader(patch[32 : 32+ctrlLen]))
	diffReader := bzip2.NewReader(bytes.NewReader(patch[32+ctrlLen : 32+ctrlLen+diffLen]))
	extraReader := bzip2.NewReader(bytes.NewReader(patch[32+ctrlLen+diffLen:]))
	newData := make([]byte, newSize)

	var oldPos, newPos int64
	for newPos < newSize {
		ctrl := make([]byte, 24)
		if _, err := io.ReadFull(ctrlReader, ctrl); err != nil {
			return nil, fmt.Errorf("read control block: %w", err)
		}

		diffBytes := readInt64(ctrl[0:8])
		extraBytes := readInt64(ctrl[8:16])
		seekBytes := readInt64(ctrl[16:24])
		if newPos+diffBytes > newSize || newPos+extraBytes > newSize {
			return nil, fmt.Errorf("patch corrupted")
		}

		diffBuf := make([]byte, diffBytes)
		if _, err := io.ReadFull(diffReader, diffBuf); err != nil {
			return nil, fmt.Errorf("read diff block: %w", err)
		}
		for i := int64(0); i < diffBytes; i++ {
			if oldPos+i >= 0 && oldPos+i < int64(len(oldData)) {
				newData[newPos+i] = byte(int(diffBuf[i]) + int(oldData[oldPos+i]))
			} else {
				newData[newPos+i] = diffBuf[i]
			}
		}
		newPos += diffBytes
		oldPos += diffBytes

		if extraBytes > 0 {
			extraBuf := make([]byte, extraBytes)
			if _, err := io.ReadFull(extraReader, extraBuf); err != nil {
				return nil, fmt.Errorf("read extra block: %w", err)
			}
			copy(newData[newPos:], extraBuf)
		}
		newPos += extraBytes
		oldPos += seekBytes
	}
	return newData, nil
}

func BsPatchFile(oldPath string, patchPath string, newPath string) error {
	oldData, err := os.ReadFile(oldPath)
	if err != nil {
		return err
	}
	patchData, err := os.ReadFile(patchPath)
	if err != nil {
		return err
	}
	newData, err := BsPatch(oldData, patchData)
	if err != nil {
		return err
	}
	return os.WriteFile(newPath, newData, 0o755)
}

func readInt64(buf []byte) int64 {
	y := binary.LittleEndian.Uint64(buf)
	if y&(1<<63) != 0 {
		return -int64(y &^ (1 << 63))
	}
	return int64(y)
}
