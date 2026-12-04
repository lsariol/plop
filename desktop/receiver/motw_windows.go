//go:build windows

package receiver

import "os"

// markDownloaded adds the Mark of the Web so Windows warns before running the file; FAT drives keep it unmarked.
func markDownloaded(path string) {
	os.WriteFile(path+":Zone.Identifier", []byte("[ZoneTransfer]\r\nZoneId=3\r\n"), 0644)
}
