package receiver

import (
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// maxNameBytes keeps names well inside Windows' 255-character limit, leaving room
// for a " (n)" suffix.
const maxNameBytes = 200

// reserved are names Windows treats as devices, with or without an extension.
var reserved = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true, "CONIN$": true, "CONOUT$": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true, "LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// safeName turns a received name into one Windows can store as a plain file in
// the delivery folder: no directories, no characters Windows forbids (":" would
// address an alternate data stream), no trailing dots or spaces, no device names.
func safeName(name string) string {
	name = path.Base(strings.ReplaceAll(name, `\`, "/"))
	var b strings.Builder
	for _, r := range name {
		if r < 32 || r == 127 || strings.ContainsRune(`<>:"/\|?*`, r) {
			b.WriteRune('_')
		} else {
			b.WriteRune(r)
		}
	}
	s := strings.TrimLeft(strings.TrimRight(b.String(), ". "), " ")
	if s == "" {
		s = "file"
	}
	stem, _, _ := strings.Cut(s, ".")
	if reserved[strings.ToUpper(strings.TrimRight(stem, " "))] {
		s = "_" + s
	}
	return truncateName(s)
}

// truncateName shortens a long name to maxNameBytes, keeping a short extension.
func truncateName(s string) string {
	if len(s) <= maxNameBytes {
		return s
	}
	ext := filepath.Ext(s)
	if len(ext) > 20 {
		ext = ""
	}
	stem := s[:len(s)-len(ext)]
	for len(stem)+len(ext) > maxNameBytes {
		_, size := utf8.DecodeLastRuneInString(stem)
		stem = stem[:len(stem)-size]
	}
	return stem + ext
}

// nameSet hands out names that are unique ignoring case, as Windows compares them.
type nameSet map[string]bool

func newNameSet() nameSet { return nameSet{} }

// claim returns name, or "stem (n).ext" if a name equal to it ignoring case is taken.
func (s nameSet) claim(name string) string {
	candidate := name
	ext := filepath.Ext(name)
	stem := name[:len(name)-len(ext)]
	for n := 2; s[strings.ToLower(candidate)]; n++ {
		candidate = fmt.Sprintf("%s (%d)%s", stem, n, ext)
	}
	s[strings.ToLower(candidate)] = true
	return candidate
}
