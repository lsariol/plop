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
	flags   [][2]string
	example string
	args    [2]int // fewest and most arguments, flags not counted
	run     func(args []string, yes bool) error
}

var commands = []command{
	{
		name:    "invite",
		summary: "Make a code that lets one person create an account",
		usage:   "plop invite",
		details: "The code works once, for 7 days. It's shown only now: the server keeps a hash.",
		example: "plop invite",
		run:     func([]string, bool) error { return runInvite() },
	},
	{
		name:    "reset-account",
		summary: "Remove an account's password and devices, for someone locked out",
		usage:   "plop reset-account <username> [--yes]",
		details: "The old password stops working and every device is signed out and removed,\n" +
			"computers paired with the older client included. What's waiting for them is\n" +
			"lost; the account and its history stay. Prints a one-time code, good for 24\n" +
			"hours: with it, the person sets a new password (POST /api/v1/auth/reset), and\n" +
			"their next device is the account's first.",
		flags:   [][2]string{{"--yes, -y", "Don't ask for confirmation"}},
		example: "plop reset-account alice",
		args:    [2]int{1, 1},
		run:     func(args []string, yes bool) error { return runReset(args[0], yes) },
	},
	{
		name:    "health",
		summary: "Check that the server in this container answers",
		usage:   "plop health",
		details: "Exits 0 while the server is up. The container's healthcheck runs it.",
		example: "plop health",
		run:     func([]string, bool) error { return runHealth() },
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
	yes := false
	var rest []string
	for _, arg := range args {
		switch {
		case arg == "--help" || arg == "-h":
			return runHelp([]string{name})
		case (arg == "--yes" || arg == "-y") && len(cmd.flags) > 0:
			yes = true
		case strings.HasPrefix(arg, "-"):
			fmt.Fprintf(os.Stderr, "✗ Unknown flag \"%s\"\nUsage: %s\n", arg, cmd.usage)
			return 1
		default:
			rest = append(rest, arg)
		}
	}
	if len(rest) < cmd.args[0] || len(rest) > cmd.args[1] {
		fmt.Fprintf(os.Stderr, "Usage: %s\n", cmd.usage)
		return 1
	}
	if err := cmd.run(rest, yes); err != nil {
		fmt.Fprintf(os.Stderr, "✗ %v\n", err)
		return 1
	}
	return 0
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
			fmt.Printf("  %-12s %s\n", f[0], f[1])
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
		if err := confirmReset(username, os.Stdin, os.Stderr); err != nil {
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

// confirmReset asks before locking an account's devices out; no answer means no.
func confirmReset(username string, in io.Reader, out *os.File) error {
	env := os.Getenv("APP_ENV")
	if env == "" {
		env = "prod"
	}
	if info, err := out.Stat(); env == "prod" && err == nil && info.Mode()&os.ModeCharDevice != 0 && os.Getenv("NO_COLOR") == "" {
		env = "\x1b[31m" + env + "\x1b[0m"
	}
	fmt.Fprintf(out, "? Remove the password and every device of \"%s\" in %s? What's waiting for them is lost. (y/N) ", username, env)
	answer, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && answer == "" {
		fmt.Fprintln(out)
		return errors.New("Reset cancelled: no answer to the confirmation. Use --yes to reset without asking.")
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
