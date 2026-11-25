//go:build !windows

package receiver

// markDownloaded marks files only on Windows.
func markDownloaded(string) {}
