package receiver

import (
	"bufio"
	"os"
	"strings"
	"sync"
)

// journalKeep is how many delivered IDs the journal remembers.
const journalKeep = 1000

// journal remembers recently delivered payload IDs, one per line, so a payload
// re-announced after its acknowledgement was lost is acknowledged again instead
// of saved a second time.
type journal struct {
	mu   sync.Mutex
	path string
	ids  []string
	set  map[string]bool
}

// newJournal loads the journal at path; "" gives one that remembers nothing.
func newJournal(path string) *journal {
	j := &journal{path: path, set: make(map[string]bool)}
	if path == "" {
		return j
	}
	f, err := os.Open(path)
	if err != nil {
		return j
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if id := strings.TrimSpace(sc.Text()); id != "" && !j.set[id] {
			j.ids = append(j.ids, id)
			j.set[id] = true
		}
	}
	return j
}

func (j *journal) has(id string) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.set[id]
}

// add records id, rewriting the file without the oldest entries once it's full.
func (j *journal) add(id string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.set[id] {
		return nil
	}
	j.ids = append(j.ids, id)
	j.set[id] = true
	if j.path == "" {
		return nil
	}
	if len(j.ids) > journalKeep*2 {
		for _, old := range j.ids[:len(j.ids)-journalKeep] {
			delete(j.set, old)
		}
		j.ids = append([]string(nil), j.ids[len(j.ids)-journalKeep:]...)
		tmp := j.path + ".tmp"
		if err := os.WriteFile(tmp, []byte(strings.Join(j.ids, "\n")+"\n"), 0600); err != nil {
			return err
		}
		return os.Rename(tmp, j.path)
	}
	f, err := os.OpenFile(j.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(id + "\n"); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
