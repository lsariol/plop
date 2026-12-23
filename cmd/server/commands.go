package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/joho/godotenv"

	"github.com/lsariol/plop/internal/config"
	"github.com/lsariol/plop/internal/db"
	"github.com/lsariol/plop/internal/v1/storage"
)

// command is one operator command; the help comes from this table.
type command struct {
	name    string
	summary string
	usage   string
	details string
	flags   []flag
	example string
	args    [2]int // fewest and most arguments, flags not counted
	run     func(args []string, flags flags) error
}

// flag is one of a command's flags; value names what follows it, and is empty for a switch.
type flag struct{ name, short, value, summary string }

// flags holds the flags that were given, by name.
type flags map[string]string

var commands = []command{
	{
		name:    "invite",
		summary: "Make a code that lets one person create an account",
		usage:   "plop invite",
		details: "The code works once, for 7 days. It's shown only now: the server keeps a hash.",
		example: "plop invite",
		run:     func([]string, flags) error { return runInvite() },
	},
	{
		name:    "reset-account",
		summary: "Remove the password and devices of someone locked out",
		usage:   "plop reset-account <username> [--yes]",
		details: "The old password stops working and every device is signed out and removed,\n" +
			"computers paired with the older client included. What's waiting for them is\n" +
			"lost; the account and its history stay. Prints a one-time code, good for 24\n" +
			"hours: with it, the person sets a new password (POST /api/v1/auth/reset), and\n" +
			"their next device is the account's first.",
		flags:   []flag{{"--yes", "-y", "", "Don't ask for confirmation"}},
		example: "plop reset-account alice",
		args:    [2]int{1, 1},
		run: func(args []string, flags flags) error {
			_, yes := flags["--yes"]
			return runReset(args[0], yes)
		},
	},
	{
		name:    "limits",
		summary: "Show or change what an account may keep on the server",
		usage:   "plop limits <username> [flags]",
		details: "Without flags it only shows them. A change holds for what's sent from then on;\n" +
			"what's already waiting stays. An account's devices see it when they next\n" +
			"connect. Make sure the disk has room for it.",
		flags: []flag{
			{"--keep", "", "<time>", "How long a send waits: 12h, 7d, delivered (until\nit arrives) or no (both devices must be online)"},
			{"--waiting", "", "<size>", "The most that waits at once: 500MB, 5GB"},
			{"--transfers", "", "<count>", "The most sends that wait at once"},
			{"--largest", "", "<size>", "The largest single send; one that has to wait\nmust also fit in --waiting"},
		},
		example: "plop limits alice\n  plop limits alice --waiting 5GB --keep 7d",
		args:    [2]int{1, 1},
		run:     func(args []string, flags flags) error { return runLimits(args[0], flags) },
	},
	{
		name:    "health",
		summary: "Check that the server in this container answers",
		usage:   "plop health",
		details: "Exits 0 while the server is up. The container's healthcheck runs it.",
		example: "plop health",
		run:     func([]string, flags) error { return runHealth() },
	},
}

// runCommand runs an operator command and returns the program's exit code.
func runCommand(name string, args []string) int {
	switch name {
	case "help", "--help", "-h":
		return runHelp(args)
	}
	cmd, ok := findCommand(name)
	if !ok {
		fmt.Fprintf(os.Stderr, "✗ There's no command \"%s\". See: plop help\n", name)
		return 1
	}
	var rest []string
	given := flags{}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--help" || arg == "-h" {
			return runHelp([]string{name})
		}
		if !strings.HasPrefix(arg, "-") {
			rest = append(rest, arg)
			continue
		}
		flagName, value, hasValue := strings.Cut(arg, "=")
		f, ok := cmd.findFlag(flagName)
		if !ok {
			fmt.Fprintf(os.Stderr, "✗ Unknown flag \"%s\"\nUsage: %s\n", flagName, cmd.usage)
			return 1
		}
		if f.value != "" && !hasValue && i+1 < len(args) {
			i++
			value, hasValue = args[i], true
		}
		if (f.value != "") != hasValue {
			fmt.Fprintf(os.Stderr, "Usage: %s\n", strings.TrimSpace("plop "+name+" … "+f.name+" "+f.value))
			return 1
		}
		given[f.name] = value
	}
	if len(rest) < cmd.args[0] || len(rest) > cmd.args[1] {
		fmt.Fprintf(os.Stderr, "Usage: %s\n", cmd.usage)
		return 1
	}
	if err := cmd.run(rest, given); err != nil {
		fmt.Fprintf(os.Stderr, "✗ %v\n", err)
		return 1
	}
	return 0
}

func (c command) findFlag(name string) (flag, bool) {
	for _, f := range c.flags {
		if name == f.name || (f.short != "" && name == f.short) {
			return f, true
		}
	}
	return flag{}, false
}

func findCommand(name string) (command, bool) {
	for _, c := range commands {
		if c.name == name {
			return c, true
		}
	}
	return command{}, false
}

func runHelp(args []string) int {
	if len(args) == 0 {
		fmt.Println("Usage: plop [command]\n\nWithout a command, plop runs the server.\n\nCommands:")
		for _, c := range commands {
			fmt.Printf("  %-15s %s\n", c.name, c.summary)
		}
		fmt.Println("\nplop help <command> shows more about one.")
		return 0
	}
	c, ok := findCommand(args[0])
	if !ok {
		fmt.Fprintf(os.Stderr, "✗ There's no command \"%s\". See: plop help\n", args[0])
		return 1
	}
	fmt.Printf("%s\n\nUsage:\n  %s\n\n%s\n", c.summary, c.usage, c.details)
	if len(c.flags) > 0 {
		fmt.Println("\nFlags:")
		for _, f := range c.flags {
			form := strings.TrimSpace(f.name + " " + f.value)
			if f.short != "" {
				form += ", " + f.short
			}
			fmt.Printf("  %-20s %s\n", form, strings.ReplaceAll(f.summary, "\n", "\n"+strings.Repeat(" ", 23)))
		}
	}
	fmt.Printf("\nExamples:\n  %s\n", c.example)
	return 0
}

// withStorage connects to the server's database for one command.
func withStorage(f func(context.Context, *storage.Store) error) error {
	if err := godotenv.Load(); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("config: %w: fix or remove .env", err)
	}
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("config: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := db.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	return f(ctx, storage.New(pool, cfg.PayloadDir, time.Now, slog.Default()))
}

func printCode(code string, expires time.Time) {
	fmt.Printf("Code:     %s\nExpires:  %s\n", code, expires.Local().Format("2006-01-02 15:04"))
}

func runInvite() error {
	return withStorage(func(ctx context.Context, s *storage.Store) error {
		code, expires, err := s.CreateInvite(ctx)
		if err != nil {
			return err
		}
		printCode(code, expires)
		fmt.Fprintln(os.Stderr, "✓ Invite made. It works once and isn't shown again.")
		return nil
	})
}

func runReset(username string, yes bool) error {
	if !yes {
		if err := confirmReset(username, os.Stdin, isTerminal(os.Stdin), os.Stderr); err != nil {
			return err
		}
	}
	return withStorage(func(ctx context.Context, s *storage.Store) error {
		code, expires, err := s.ResetAccount(ctx, username)
		var refused *storage.Refusal
		if errors.As(err, &refused) {
			return fmt.Errorf("%s Check the spelling of \"%s\"", refused.Message, username)
		}
		if err != nil {
			return err
		}
		printCode(code, expires)
		fmt.Fprintf(os.Stderr, "✓ \"%s\" has no password or devices now. The code sets a new password; it isn't shown again.\n", username)
		return nil
	})
}

func isTerminal(f *os.File) bool {
	info, err := f.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}

// confirmReset asks before locking an account's devices out; no answer means no.
func confirmReset(username string, in io.Reader, terminal bool, out *os.File) error {
	noAnswer := errors.New("Reset cancelled: no answer to the confirmation. Use --yes to reset without asking.")
	if !terminal {
		return noAnswer
	}
	env := os.Getenv("APP_ENV")
	if env == "" {
		env = "prod"
	}
	if env == "prod" && isTerminal(out) && os.Getenv("NO_COLOR") == "" {
		env = "\x1b[31m" + env + "\x1b[0m"
	}
	fmt.Fprintf(out, "? Remove the password and every device of \"%s\" in %s? What's waiting for them is lost. (y/N) ", username, env)
	answer, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && answer == "" {
		fmt.Fprintln(out)
		return noAnswer
	}
	switch strings.ToLower(strings.TrimSpace(answer)) {
	case "y", "yes":
		return nil
	}
	return errors.New("Reset cancelled.")
}

// runHealth asks the server in this container; the compose healthcheck runs it.
func runHealth() error {
	port := os.Getenv("SERVER_PORT")
	if port == "" {
		port = "8080"
	}
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://localhost:" + port + "/health")
	if err != nil {
		return fmt.Errorf("health: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health: the server answered %s", resp.Status)
	}
	return nil
}
