package receiver

import (
	"strings"
	"testing"
)

func TestSafeName(t *testing.T) {
	tests := map[string]string{
		"report.pdf":        "report.pdf",
		"../../evil.txt":    "evil.txt",
		`C:\Users\x\a.txt`:  "a.txt",
		"nul":               "_nul",
		"COM1.log":          "_COM1.log",
		"lpt9":              "_lpt9",
		"console.txt":       "console.txt",
		"a<b>c|d?e*f\".txt": "a_b_c_d_e_f_.txt",
		"stream.txt:hidden": "stream.txt_hidden",
		"tab\there":         "tab_here",
		"dots...":           "dots",
		"   ":               "file",
		"..":                "file",
		"  lead.txt":        "lead.txt",
	}
	for in, want := range tests {
		if got := safeName(in); got != want {
			t.Errorf("safeName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestSafeNameTruncatesKeepingExtension(t *testing.T) {
	got := safeName(strings.Repeat("é", 150) + ".jpg")
	if len(got) > maxNameBytes || !strings.HasSuffix(got, ".jpg") || !strings.HasPrefix(got, "é") {
		t.Errorf("got %d bytes: %q", len(got), got)
	}
	if strings.ContainsRune(got, '\uFFFD') {
		t.Error("truncation split a character")
	}
}

func TestNameSetIgnoresCase(t *testing.T) {
	s := newNameSet()
	for i, want := range []string{"a.txt", "A (2).TXT", "a (3).txt"} {
		in := []string{"a.txt", "A.TXT", "a.txt"}[i]
		if got := s.claim(in); got != want {
			t.Errorf("claim(%q) = %q, want %q", in, got, want)
		}
	}
}
