package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestCommandArguments(t *testing.T) {
	tests := []struct {
		line string
		want int
	}{
		{"help", 0},
		{"--help", 0},
		{"help reset-account", 0},
		{"invite --help", 0},
		{"help nothing", 1},
		{"nothing", 1},
		{"invite alice", 1},
		{"invite --yes", 1},
		{"reset-account", 1},
		{"reset-account --yes", 1},
		{"reset-account alice bob --yes", 1},
		{"reset-account alice --force", 1},
		{"reset-account alice --yes=no", 1},
		{"help limits", 0},
		{"limits", 1},
		{"limits --waiting 5GB", 1},
		{"limits alice --waiting", 1},
		{"limits alice --waiting=lots", 1},
		{"limits alice --keep forever", 1},
	}
	for _, tt := range tests {
		t.Run(tt.line, func(t *testing.T) {
			args := strings.Fields(tt.line)
			if got := runCommand(args[0], args[1:]); got != tt.want {
				t.Errorf("exit code %d, want %d", got, tt.want)
			}
		})
	}
}

func TestResetIsConfirmed(t *testing.T) {
	out, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	for answer, want := range map[string]bool{"y\n": true, "YES\r\n": true, "y": true, "\n": false, "n\n": false, "yep\n": false, "": false} {
		if got := confirmReset("alice", strings.NewReader(answer), true, out) == nil; got != want {
			t.Errorf("answering %q confirms: %v, want %v", answer, got, want)
		}
	}
	for name, err := range map[string]error{
		"without an answer":  confirmReset("alice", strings.NewReader(""), true, out),
		"without a terminal": confirmReset("alice", strings.NewReader("y\n"), false, out),
	} {
		if err == nil || !strings.Contains(err.Error(), "--yes") {
			t.Errorf("%s the error is %v, which doesn't mention --yes", name, err)
		}
	}
}

func TestHelpFitsTheTerminal(t *testing.T) {
	out, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	stdout := os.Stdout
	os.Stdout = out
	defer func() { os.Stdout = stdout }()
	runHelp(nil)
	for _, c := range commands {
		runHelp([]string{c.name})
	}
	help, err := os.ReadFile(out.Name())
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.Lines(string(help)) {
		if n := utf8.RuneCountInString(strings.TrimRight(line, "\n")); n > 80 {
			t.Errorf("%d characters: %s", n, line)
		}
	}
}
