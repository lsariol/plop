package storage

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"

	"github.com/lsariol/plop/internal/protocol"
)

// The states of a tag; the last two are gone for good.
const (
	TagLive    = "live"
	TagDeleted = "deleted"
	TagMerged  = "merged"
)

const (
	maxTagChanges = 100
	maxLiveTags   = 500
	// maxTags bounds what an account can pile up by making and deleting tags.
	maxTags = 5000
	// goneTagTTL is how long a deleted or merged tag is remembered for devices that are away.
	goneTagTTL = 180 * 24 * time.Hour
)

// Tag is one of the account's tags.
type Tag struct {
	ID         protocol.ID  `json:"id"`
	Name       string       `json:"name"`
	Color      *string      `json:"color"`
	Pinned     bool         `json:"pinned"`
	Revision   int64        `json:"revision"` // the account's, when this tag last changed
	State      string       `json:"state"`
	MergedInto *protocol.ID `json:"merged_into"`
}

const tagColumns = `id, name, color, pinned, revision, state, merged_into`

func scanTag(row pgx.Row) (t Tag, err error) {
	var into protocol.ID
	err = row.Scan(idColumn{&t.ID}, &t.Name, &t.Color, &t.Pinned, &t.Revision, &t.State, idColumn{&into})
	t.MergedInto = idOrNull(into)
	return t, err
}

// TagList is what a device needs to bring its list of tags up to Revision.
type TagList struct {
	Revision int64 `json:"revision"`
	Complete bool  `json:"complete"` // Tags is every live or merged tag, not what changed
	Tags     []Tag `json:"tags"`
}

// Tags returns what changed after a revision. Without one, or if some change since was forgotten, it's every tag but the deleted ones.
func (s *Store) Tags(ctx context.Context, account protocol.ID, after *int64) (list TagList, err error) {
	// One snapshot, or tags could be forgotten between the two reads and the list wouldn't say that it lacks them.
	snapshot := pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	err = pgx.BeginTxFunc(ctx, s.pool, snapshot, func(tx pgx.Tx) error {
		var forgotten int64
		err := tx.QueryRow(ctx, `SELECT tags_revision, tags_forgotten FROM accounts WHERE id = $1`, account[:]).Scan(&list.Revision, &forgotten)
		if errors.Is(err, pgx.ErrNoRows) {
			return Refuse(SignedOut, "This account no longer exists.")
		}
		if err != nil {
			return err
		}
		// A revision from the future was seen before the database was restored from a backup.
		list.Complete = after == nil || *after < forgotten || *after > list.Revision
		query, args := `revision > $2`, []any{account[:], after}
		if list.Complete {
			query, args = `state <> 'deleted'`, args[:1]
		}
		rows, err := tx.Query(ctx, `SELECT `+tagColumns+` FROM tags WHERE account_id = $1 AND `+query+` ORDER BY revision`, args...)
		if err != nil {
			return err
		}
		list.Tags, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Tag, error) { return scanTag(row) })
		return err
	})
	return list, dbError("list the tags", err)
}

// TagChange is one change to the list of tags.
type TagChange struct {
	Op     string           `json:"op"`
	ID     protocol.ID      `json:"id"`
	Name   Optional[string] `json:"name"`
	Color  Optional[string] `json:"color"`
	Pinned Optional[bool]   `json:"pinned"`
	Into   protocol.ID      `json:"into"`
}

// TagResult is the outcome of one change: the tag as it left it, or why it was refused.
type TagResult struct {
	Tag     *Tag // with Refused, the one in the way
	Refused *Refusal
}

// TagChanges is the outcome of ChangeTags.
type TagChanges struct {
	Revision int64
	Changed  bool
	Results  []TagResult // one for each change
}

// ChangeTags carries out changes in order; one that's refused, or can't be read, doesn't stop the others.
func (s *Store) ChangeTags(ctx context.Context, c Caller, changes []json.RawMessage) (out TagChanges, err error) {
	if len(changes) == 0 || len(changes) > maxTagChanges {
		return out, Refuse(InvalidRequest, "Send 1 to 100 changes.")
	}
	err = s.inTx(ctx, "change the tags", func(tx pgx.Tx) error {
		// The lock lasts until the commit, so revisions become visible in their order and nobody can skip one.
		if err := lockAsTrusted(ctx, tx, c); err != nil {
			return err
		}
		e := tagEditor{tx: tx, account: c.Account, now: s.now()}
		if err := tx.QueryRow(ctx, `SELECT tags_revision FROM accounts WHERE id = $1`, c.Account[:]).Scan(&e.revision); err != nil {
			return err
		}
		before := e.revision
		for _, raw := range changes {
			tag, err := e.apply(ctx, raw)
			result := TagResult{Tag: tag}
			if err != nil && !errors.As(err, &result.Refused) {
				return err
			}
			out.Results = append(out.Results, result)
		}
		out.Revision, out.Changed = e.revision, e.revision != before
		if !out.Changed {
			return nil
		}
		_, err := tx.Exec(ctx, `UPDATE accounts SET tags_revision = $2 WHERE id = $1`, c.Account[:], e.revision)
		return err
	})
	return out, err
}

// tagEditor changes an account's tags in a transaction that holds the account's lock.
type tagEditor struct {
	tx       pgx.Tx
	account  protocol.ID
	now      time.Time
	revision int64
}

// apply carries out one change. A refusal comes before anything is written.
func (e *tagEditor) apply(ctx context.Context, raw json.RawMessage) (*Tag, error) {
	var change TagChange
	if json.Unmarshal(raw, &change) != nil {
		return nil, Refuse(InvalidRequest, "The change isn't of the right form.")
	}
	if change.ID == (protocol.ID{}) {
		return nil, Refuse(InvalidRequest, "id is required.")
	}
	if err := change.check(); err != nil {
		return nil, err
	}
	tag, err := e.get(ctx, change.ID)
	if err != nil {
		return nil, err
	}
	switch {
	case change.Op == "create" && tag == nil:
		return e.create(ctx, change)
	case tag == nil:
		return nil, Refuse(NotFound, "There's no such tag.")
	case change.Op == "create" || tag.State != TagLive:
		return tag, nil // done before, or too late
	case change.Op == "change":
		return e.change(ctx, *tag, change)
	case change.Op == "merge":
		return e.merge(ctx, *tag, change.Into)
	}
	tag.State = TagDeleted
	return e.save(ctx, *tag)
}

// check refuses what can't be right whatever the account's tags are, and cleans the name.
func (c *TagChange) check() error {
	switch c.Op {
	case "delete":
		return nil
	case "merge":
		if c.Into == (protocol.ID{}) || c.Into == c.ID {
			return Refuse(InvalidRequest, "into must be another tag's ID.")
		}
		return nil
	case "create", "change":
	default:
		return Refuse(InvalidRequest, "op must be create, change, merge or delete.")
	}
	if c.Name.Given || c.Op == "create" {
		if c.Name.Value == nil {
			return Refuse(InvalidRequest, "A tag needs a name.")
		}
		name := cleanTagName(*c.Name.Value)
		if n := utf8.RuneCountInString(name); n < 1 || n > protocol.MaxTagLength || strings.ContainsFunc(name, unicode.IsControl) {
			return Refuse(InvalidRequest, "A tag's name must be 1 to 50 characters.")
		}
		c.Name.Value = &name
	}
	if c.Color.Value != nil && !colorPattern.MatchString(*c.Color.Value) {
		return Refuse(InvalidRequest, "color must be 1 to 20 letters a to z, or null for none.")
	}
	if c.Pinned.Given && c.Pinned.Value == nil {
		return Refuse(InvalidRequest, "pinned must be true or false.")
	}
	return nil
}

var colorPattern = regexp.MustCompile(`^[a-z]{1,20}$`)

// cleanTagName is how a name is stored: composed (NFC), and spaced by single spaces.
func cleanTagName(name string) string {
	return strings.Join(strings.Fields(norm.NFC.String(name)), " ")
}

// lowerTagName is what tag names are compared by: Unicode's full lowercase, as browsers have it, unlike strings.ToLower.
func lowerTagName(name string) string { return cases.Lower(language.Und).String(name) }

func (e *tagEditor) create(ctx context.Context, c TagChange) (*Tag, error) {
	if same, err := e.named(ctx, *c.Name.Value); same != nil || err != nil {
		return same, err
	}
	var live, all int
	if err := e.tx.QueryRow(ctx,
		`SELECT count(*) FILTER (WHERE state = 'live'), count(*) FROM tags WHERE account_id = $1`, e.account[:],
	).Scan(&live, &all); err != nil {
		return nil, err
	}
	if live >= maxLiveTags {
		return nil, Refuse(QuotaFull, "An account can have 500 tags. Delete or merge some first.")
	}
	if all >= maxTags {
		return nil, Refuse(QuotaFull, "Too many tags were made and deleted in the last 180 days.")
	}
	tag := Tag{ID: c.ID, State: TagLive}
	c.applyTo(&tag)
	return e.save(ctx, tag)
}

func (e *tagEditor) change(ctx context.Context, tag Tag, c TagChange) (*Tag, error) {
	changed := tag
	c.applyTo(&changed)
	if changed.Name == tag.Name && changed.Pinned == tag.Pinned && sameColor(changed.Color, tag.Color) {
		return &tag, nil
	}
	if same, err := e.named(ctx, changed.Name); err != nil {
		return nil, err
	} else if same != nil && same.ID != tag.ID {
		return same, Refuse(Conflict, "Another tag has this name.")
	}
	return e.save(ctx, changed)
}

// applyTo sets the fields that were given.
func (c *TagChange) applyTo(t *Tag) {
	if c.Name.Given {
		t.Name = *c.Name.Value
	}
	if c.Color.Given {
		t.Color = c.Color.Value
	}
	if c.Pinned.Given {
		t.Pinned = *c.Pinned.Value
	}
}

func sameColor(a, b *string) bool { return a == b || a != nil && b != nil && *a == *b }

func (e *tagEditor) merge(ctx context.Context, tag Tag, id protocol.ID) (*Tag, error) {
	into, err := e.get(ctx, id)
	if into != nil && into.State == TagMerged {
		into, err = e.get(ctx, *into.MergedInto)
	}
	if err != nil {
		return nil, err
	}
	if into == nil || into.State != TagLive {
		return nil, Refuse(NotFound, "The tag to merge into doesn't exist any more.")
	}
	if into.ID == tag.ID {
		return &tag, nil // merged the other way round already
	}
	tag.State, tag.MergedInto = TagMerged, &into.ID
	saved, err := e.save(ctx, tag)
	if err != nil {
		return nil, err
	}
	followed, err := e.tx.Exec(ctx,
		`UPDATE tags t SET merged_into = $3, revision = $4 + f.n, changed_at = $5
           FROM (SELECT id, row_number() OVER (ORDER BY revision) AS n FROM tags WHERE account_id = $1 AND merged_into = $2) f
          WHERE t.account_id = $1 AND t.id = f.id`, e.account[:], tag.ID[:], into.ID[:], e.revision, e.now)
	e.revision += followed.RowsAffected()
	return saved, err
}

// get returns one of the account's tags, or nil.
func (e *tagEditor) get(ctx context.Context, id protocol.ID) (*Tag, error) {
	return e.find(ctx, `id = $2`, id[:])
}

// named returns the live tag with a name, or nil.
func (e *tagEditor) named(ctx context.Context, name string) (*Tag, error) {
	return e.find(ctx, `state = 'live' AND lower_name = $2`, lowerTagName(name))
}

func (e *tagEditor) find(ctx context.Context, where string, arg any) (*Tag, error) {
	tag, err := scanTag(e.tx.QueryRow(ctx, `SELECT `+tagColumns+` FROM tags WHERE account_id = $1 AND `+where, e.account[:], arg))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &tag, err
}

// save writes a new or changed tag under the account's next revision.
func (e *tagEditor) save(ctx context.Context, tag Tag) (*Tag, error) {
	e.revision++
	tag.Revision = e.revision
	var into []byte
	if tag.MergedInto != nil {
		into = tag.MergedInto[:]
	}
	_, err := e.tx.Exec(ctx,
		`INSERT INTO tags (account_id, id, name, lower_name, color, pinned, state, merged_into, revision, changed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (account_id, id) DO UPDATE SET (name, lower_name, color, pinned, state, merged_into, revision, changed_at) =
             (excluded.name, excluded.lower_name, excluded.color, excluded.pinned, excluded.state, excluded.merged_into, excluded.revision, excluded.changed_at)`,
		e.account[:], tag.ID[:], tag.Name, lowerTagName(tag.Name), tag.Color, tag.Pinned, tag.State, into, tag.Revision, e.now)
	return &tag, err
}

// ForgetTags deletes tags that have been gone for a long time, and notes up to where changes are now missing.
func (s *Store) ForgetTags(ctx context.Context) error {
	before := s.now().Add(-goneTagTTL)
	accounts, err := collectIDs(s.pool.Query(ctx, `SELECT DISTINCT account_id FROM tags WHERE state <> 'live' AND changed_at <= $1`, before))
	if err != nil {
		return dbError("find old tags", err)
	}
	for _, account := range accounts {
		err := s.inTx(ctx, "forget old tags", func(tx pgx.Tx) error {
			_, err := lockAccount(ctx, tx, account)
			var refused *Refusal
			if errors.As(err, &refused) {
				return nil // the account was just deleted
			}
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx,
				`UPDATE accounts SET tags_forgotten = greatest(tags_forgotten,
                        (SELECT max(revision) FROM tags WHERE account_id = $1 AND state <> 'live' AND changed_at <= $2))
                  WHERE id = $1`, account[:], before); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `DELETE FROM tags WHERE account_id = $1 AND state <> 'live' AND changed_at <= $2`, account[:], before)
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}
