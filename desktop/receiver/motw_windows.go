//go:build windows

package receiver

import "os"

// markDownloaded tags a received file as coming from the internet (Mark of the
// Web), so Windows warns before running it. Volumes without alternate data
// streams, such as FAT drives, can't hold the mark; the file is kept regardless.
func markDownloaded(path string) {
	os.WriteFile(path+":Zone.Identifier", []byte("[ZoneTransfer]\r\nZoneId=3\r\n"), 0644)
}
