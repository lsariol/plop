package v1_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/lsariol/plop/internal/protocol"
	"github.com/lsariol/plop/internal/v1/storage"
)

const goneTagTTL = 180 * 24 * time.Hour

type tagAnswer struct {
	Revision int64
	Results  []struct {
		Tag   *storage.Tag
		Error *struct{ Code, Message string }
	}
}

func (d *device) changeTags(changes ...any) tagAnswer {
	d.t.Helper()
	var answer tagAnswer
	d.do("POST", "/tags", object{"changes": changes}).ok(200, &answer)
	if len(answer.Results) != len(changes) {
		d.t.Fatalf("%d results for %d changes", len(answer.Results), len(changes))
	}
	return answer
}

// changeTag makes one change that's expected to work.
func (d *device) changeTag(change object) storage.Tag {
	d.t.Helper()
	r := d.changeTags(change).Results[0]
	if r.Error != nil || r.Tag == nil {
		d.t.Fatalf("%v: %+v", change, r.Error)
	}
	return *r.Tag
}

// refuseTag makes one change that's expected to be refused, and returns the tag that came along.
func (d *device) refuseTag(change any, code string) *storage.Tag {
	d.t.Helper()
	r := d.changeTags(change).Results[0]
	if r.Error == nil || r.Error.Code != code || r.Error.Message == "" {
		d.t.Fatalf("%v: %+v %+v, want %s", change, r.Tag, r.Error, code)
	}
	return r.Tag
}

func (d *device) newTag(name string) storage.Tag {
	d.t.Helper()
	id := protocol.NewID()
	tag := d.changeTag(object{"op": "create", "id": id, "name": name})
	if tag.ID != id || tag.State != "live" {
		d.t.Fatalf("creating %q gave %+v", name, tag)
	}
	return tag
}

func (d *device) tags(query string) storage.TagList {
	d.t.Helper()
	var list storage.TagList
	d.do("GET", "/tags"+query, nil).ok(200, &list)
	return list
}

func (d *device) tagsAfter(revision int64) storage.TagList {
	d.t.Helper()
	return d.tags(fmt.Sprintf("?after=%d", revision))
}

func rename(t storage.Tag, name string) object {
	return object{"op": "change", "id": t.ID, "name": name}
}
func remove(t storage.Tag) object { return object{"op": "delete", "id": t.ID} }
func mergeInto(t, into storage.Tag) object {
	return object{"op": "merge", "id": t.ID, "into": into.ID}
}

// describe writes tags as "name:state", with what they were merged into.
func describe(tags []storage.Tag, known ...storage.Tag) string {
	names := map[protocol.ID]string{}
	for _, t := range slices.Concat(known, tags) {
		names[t.ID] = t.Name
	}
	var out []string
	for _, t := range tags {
		text := t.Name + ":" + t.State
		if t.MergedInto != nil {
			text += ">" + names[*t.MergedInto]
		}
		out = append(out, text)
	}
	return strings.Join(out, " ")
}

func TestTags(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	var server struct {
		Revision int
		Features []string
	}
	a.do("GET", "/server", nil).ok(200, &server)
	if server.Revision != 3 || !slices.Contains(server.Features, "tags") {
		t.Errorf("GET /server = %+v", server)
	}
	if r := a.do("GET", "/tags", nil).ok(200, nil); strings.TrimSpace(string(r.body)) != `{"revision":0,"complete":true,"tags":[]}` {
		t.Errorf("without tags: %s", r.body)
	}
	if r := a.do("GET", "/tags?after=0", nil).ok(200, nil); strings.TrimSpace(string(r.body)) != `{"revision":0,"complete":false,"tags":[]}` {
		t.Errorf("without changes: %s", r.body)
	}

	id := protocol.NewID()
	var raw object
	a.do("POST", "/tags", object{"changes": []object{{"op": "create", "id": id, "name": "Hospital", "color": "blue", "extra": 1}}}).ok(200, &raw)
	want := object{"revision": 1.0, "results": []any{object{"tag": object{
		"id": id.String(), "name": "Hospital", "color": "blue", "pinned": false, "revision": 1.0, "state": "live", "merged_into": nil}}}}
	if fmt.Sprint(raw) != fmt.Sprint(want) {
		t.Errorf("creating answers %v\nwant %v", raw, want)
	}
	work := b.changeTag(object{"op": "create", "id": protocol.NewID(), "name": "Work", "pinned": true, "color": nil})
	if work.Color != nil || !work.Pinned || work.Revision != 2 {
		t.Errorf("created %+v", work)
	}

	// Only what was given changes, and only a real change takes a revision.
	hospital := a.changeTag(object{"op": "change", "id": id, "pinned": true})
	if hospital.Name != "Hospital" || hospital.Color == nil || *hospital.Color != "blue" || !hospital.Pinned || hospital.Revision != 3 {
		t.Errorf("after pinning: %+v", hospital)
	}
	for _, same := range []object{
		{"op": "change", "id": id}, {"op": "change", "id": id, "pinned": true}, {"op": "change", "id": id, "name": " Hospital ", "color": "blue"},
	} {
		if got := a.changeTags(same); got.Revision != 3 || got.Results[0].Tag.Revision != 3 {
			t.Errorf("%v changed something: %+v", same, got)
		}
	}
	if got := b.changeTag(object{"op": "change", "id": id, "color": nil, "name": "hospital"}); got.Color != nil || got.Name != "hospital" || got.Revision != 4 {
		t.Errorf("after removing the color: %+v", got)
	}
	if got := b.changeTag(object{"op": "change", "id": id, "color": "chartreuse"}); *got.Color != "chartreuse" {
		t.Errorf("a color the server doesn't know: %+v", got)
	}
	b.changeTag(remove(work))

	if l := a.tagsAfter(2); l.Complete || l.Revision != 6 || describe(l.Tags) != "hospital:live Work:deleted" || l.Tags[0].Revision != 5 || l.Tags[1].Revision != 6 {
		t.Errorf("after 2: %+v", l)
	}
	if l := a.tagsAfter(6); l.Complete || l.Revision != 6 || len(l.Tags) != 0 {
		t.Errorf("after the last: %+v", l)
	}
	if l := a.tags(""); !l.Complete || l.Revision != 6 || describe(l.Tags) != "hospital:live" {
		t.Errorf("the whole list: %+v", l)
	}
	// A revision from before the database went back to a backup.
	if l := a.tagsAfter(7); !l.Complete || l.Revision != 6 || len(l.Tags) != 1 {
		t.Errorf("after a revision that never was: %+v", l)
	}
	for _, bad := range []string{"-1", "x", "1.5", "99999999999999999999"} {
		a.do("GET", "/tags?after="+bad, nil).refused(400, "invalid_request")
	}
}

func TestTagNames(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	for _, c := range []struct{ sent, stored string }{
		{"  Work \t", "Work"},
		{"To \n\t do\u3000list", "To do list"},
		{"\u2028a\u00a0\u0085b", "a b"},
		{"Cafe\u0301", "Café"},
		{"👩‍👩‍👧 family", "👩‍👩‍👧 family"},
		{strings.Repeat("e\u0301", 50), strings.Repeat("é", 50)},
		{" " + strings.Repeat("𝕏", 50) + " ", strings.Repeat("𝕏", 50)},
	} {
		if got := a.newTag(c.sent); got.Name != c.stored {
			t.Errorf("%q is stored as %q, want %q", c.sent, got.Name, c.stored)
		}
	}
	for _, bad := range []any{"", " \t\n", strings.Repeat("a", 51), "a\x00b", "a\x07", "a\u009fb", nil, 7, object{}} {
		a.refuseTag(object{"op": "create", "id": protocol.NewID(), "name": bad}, "invalid_request")
		a.refuseTag(object{"op": "change", "id": a.tags("").Tags[0].ID, "name": bad}, "invalid_request")
	}
	a.refuseTag(object{"op": "create", "id": protocol.NewID()}, "invalid_request")

	// Names are the same if their lowercase forms are, as JavaScript makes them.
	for _, c := range []struct{ first, second string }{
		{"Street", "STREET"}, {"Été", "e\u0301TE\u0301"}, {"ΟΔΟΣ", "οδος"}, {"İzmir", "i\u0307ZMIR"}, {"Two  words", "two WORDS"},
	} {
		first := a.newTag(c.first)
		got := a.changeTag(object{"op": "create", "id": protocol.NewID(), "name": c.second, "color": "red", "pinned": true})
		if got.ID != first.ID || got.Name != first.Name || got.Color != nil || got.Pinned || got.Revision != first.Revision {
			t.Errorf("creating %q after %q gave %+v", c.second, c.first, got)
		}
	}
	a.newTag("Strasse")
	a.newTag("Straße")
	a.newTag("Izmir")
}

func TestRenamingTags(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	work, home := a.newTag("Work"), a.newTag("Home")

	// A refused change changes nothing at all, and names the tag in the way.
	taken := a.refuseTag(object{"op": "change", "id": home.ID, "name": "WORK", "color": "red", "pinned": true}, "conflict")
	if taken == nil || taken.ID != work.ID || taken.Name != "Work" {
		t.Errorf("a conflict came with %+v", taken)
	}
	if l := a.tags(""); l.Revision != 2 || l.Tags[1].Color != nil || l.Tags[1].Pinned {
		t.Errorf("after a refused change: %+v", l)
	}
	if got := a.changeTag(rename(work, "WORK")); got.Name != "WORK" {
		t.Errorf("another case of its own name: %+v", got)
	}

	// Names swap through a third one, and a gone tag's name is free.
	a.changeTags(rename(work, "x"), rename(home, "Work"), rename(work, "Home"), remove(work))
	if got := a.newTag("home"); got.ID == work.ID {
		t.Error("a deleted tag came back")
	}
	if l := a.tags(""); describe(l.Tags) != "Work:live home:live" {
		t.Errorf("after swapping: %s", describe(l.Tags))
	}
}

func TestMergingTags(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	one, two, three, four, loose := a.newTag("one"), a.newTag("two"), a.newTag("three"), a.newTag("four"), a.newTag("loose")
	all := []storage.Tag{one, two, three, four, loose}
	expect := func(after int64, want string) storage.TagList {
		t.Helper()
		l := a.tagsAfter(after)
		if got := describe(l.Tags, all...); got != want {
			t.Errorf("after %d: %s\nwant %s", after, got, want)
		}
		for i, tag := range l.Tags {
			if tag.Revision <= after || i > 0 && tag.Revision <= l.Tags[i-1].Revision || tag.Revision > l.Revision {
				t.Errorf("revision %d is out of order", tag.Revision)
			}
		}
		return l
	}

	if got := a.changeTag(mergeInto(one, two)); got.State != "merged" || got.MergedInto == nil || *got.MergedInto != two.ID || got.Revision != 6 {
		t.Errorf("merging: %+v", got)
	}
	a.changeTag(mergeInto(three, two))
	expect(5, "one:merged>two three:merged>two")

	// Those merged into a tag follow it, each with a revision of its own.
	if got := a.changeTags(mergeInto(two, four)); got.Revision != 10 || got.Results[0].Tag.Revision != 8 {
		t.Errorf("merging a tag others were merged into: %+v", got)
	}
	expect(7, "two:merged>four one:merged>four three:merged>four")

	// Merging into one that was merged goes on to where that one went.
	if got := a.changeTag(mergeInto(loose, one)); *got.MergedInto != four.ID {
		t.Errorf("merged into %s, want %s", got.MergedInto, four.ID)
	}
	// Merged the other way round on another device meanwhile: they're one tag already.
	if got := a.changeTags(mergeInto(four, two)); got.Revision != 11 || got.Results[0].Tag.State != "live" {
		t.Errorf("merging a tag into itself in the end: %+v", got.Results[0])
	}
	expect(10, "loose:merged>four")

	// Deleting it leaves the others merged into it, and nothing can be merged into any of them.
	a.changeTag(remove(four))
	expect(11, "four:deleted")
	last := a.newTag("last")
	a.refuseTag(mergeInto(last, four), "not_found")
	a.refuseTag(mergeInto(last, two), "not_found")
	a.refuseTag(object{"op": "merge", "id": last.ID, "into": protocol.NewID()}, "not_found")
	a.refuseTag(mergeInto(last, last), "invalid_request")
	a.refuseTag(object{"op": "merge", "id": last.ID}, "invalid_request")
	expect(12, "last:live")
}

func TestRepeatedTagChanges(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	one, two, three := protocol.NewID(), protocol.NewID(), protocol.NewID()
	changes := []any{
		object{"op": "create", "id": one, "name": "One"},
		object{"op": "create", "id": two, "name": "Two", "pinned": true},
		object{"op": "create", "id": three, "name": "Three"},
		object{"op": "change", "id": one, "name": "First", "color": "red"},
		object{"op": "merge", "id": one, "into": two},
		object{"op": "delete", "id": three},
	}
	first := a.changeTags(changes...)
	if first.Revision != 6 {
		t.Fatalf("the first time: %+v", first)
	}
	// Each result is the tag as that change left it.
	if states := describe([]storage.Tag{*first.Results[0].Tag, *first.Results[3].Tag, *first.Results[4].Tag}, *first.Results[1].Tag); states != "One:live First:live First:merged>Two" {
		t.Errorf("results: %s", states)
	}
	before := a.tagsAfter(0)
	again := a.changeTags(changes...)
	if again.Revision != 6 {
		t.Errorf("repeating took the revision to %d", again.Revision)
	}
	for i, r := range again.Results {
		if r.Error != nil || r.Tag.ID != first.Results[i].Tag.ID {
			t.Errorf("repeating change %d: %+v %+v", i, r.Tag, r.Error)
		}
	}
	if after := a.tagsAfter(0); fmt.Sprint(describe(after.Tags)) != describe(before.Tags) {
		t.Errorf("repeating changed the tags to %s", describe(after.Tags))
	}
	// Gone tags stay as they are, whatever is asked.
	for _, change := range []object{
		{"op": "change", "id": three, "name": "Back"}, {"op": "merge", "id": three, "into": two}, {"op": "delete", "id": three},
		{"op": "create", "id": three, "name": "Back"}, {"op": "merge", "id": three, "into": protocol.NewID()},
	} {
		if got := a.changeTag(change); got.State != "deleted" || got.Name != "Three" || got.Revision != 6 {
			t.Errorf("%v: %+v", change, got)
		}
	}
	if got := a.changeTag(object{"op": "delete", "id": one}); got.State != "merged" {
		t.Errorf("deleting a merged tag: %+v", got)
	}
}

func TestRefusedTagChanges(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	tag := a.newTag("Work")
	for _, bad := range []any{
		nil, 7, "x", []int{1}, object{}, object{"op": "create", "name": "x"}, object{"op": "create", "id": "x", "name": "x"},
		object{"op": "create", "id": protocol.ID{}, "name": "x"}, object{"op": "paint", "id": tag.ID}, object{"id": tag.ID},
		object{"op": "change", "id": tag.ID, "color": ""}, object{"op": "change", "id": tag.ID, "color": "Red"},
		object{"op": "change", "id": tag.ID, "color": "red\n"}, object{"op": "change", "id": tag.ID, "color": strings.Repeat("a", 21)},
		object{"op": "change", "id": tag.ID, "color": 3}, object{"op": "change", "id": tag.ID, "pinned": nil}, object{"op": "change", "id": tag.ID, "pinned": "yes"},
	} {
		if with := a.refuseTag(bad, "invalid_request"); with != nil {
			t.Errorf("%v came with %+v", bad, with)
		}
	}
	for _, op := range []string{"change", "merge", "delete"} {
		a.refuseTag(object{"op": op, "id": protocol.NewID(), "into": tag.ID}, "not_found")
	}

	// Those after a refused one still count.
	got := a.changeTags(rename(tag, ""), 7, object{"op": "create", "id": protocol.NewID(), "name": "Next"}, remove(tag))
	if got.Results[0].Error == nil || got.Results[1].Error == nil || got.Results[2].Error != nil || got.Results[3].Error != nil || got.Revision != 3 {
		t.Errorf("with two refused: %+v", got)
	}

	for _, bad := range []any{object{}, object{"changes": nil}, object{"changes": []int{}}, object{"changes": 7}, []int{}, object{"changes": make([]object, 101)}} {
		a.do("POST", "/tags", bad).refused(400, "invalid_request")
	}
	if l := a.tags(""); l.Revision != 3 || describe(l.Tags) != "Next:live" {
		t.Errorf("in the end: %+v", l)
	}
}

func TestTagLimits(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	n := 0
	fill := func(count int) (changes []any) {
		for range count {
			n++
			changes = append(changes, object{"op": "create", "id": protocol.NewID(), "name": fmt.Sprintf("Tag %d", n)})
		}
		return changes
	}
	for range 5 {
		a.changeTags(fill(100)...)
	}
	l := b.tagsAfter(0)
	if whole := b.tags(""); l.Revision != 500 || len(l.Tags) != 500 || len(whole.Tags) != 500 {
		t.Fatalf("revision %d with %d and %d tags, want 500", l.Revision, len(l.Tags), len(whole.Tags))
	}
	a.refuseTag(object{"op": "create", "id": protocol.NewID(), "name": "One more"}, "quota_full")
	if got := a.changeTag(object{"op": "create", "id": protocol.NewID(), "name": "TAG 7"}); got.ID != l.Tags[6].ID {
		t.Errorf("creating one that exists: %+v", got)
	}
	a.changeTag(rename(l.Tags[0], "Renamed"))
	a.changeTag(remove(l.Tags[1]))
	a.newTag("One more")

	// Another account has its own.
	stranger := s.firstDevice(s.user())
	stranger.newTag("Tag 7")

	// Gone tags count too in the end, so an account can't pile them up.
	s.exec(`INSERT INTO tags (account_id, id, name, lower_name, pinned, state, revision, changed_at)
	        SELECT $1, uuid_send(gen_random_uuid()), 'x', 'x', false, 'deleted', 1000 + n, $2 FROM generate_series(1, 4500) n`, a.account[:], s.now())
	s.exec(`UPDATE accounts SET tags_revision = 5500 WHERE id = $1`, a.account[:])
	a.changeTag(remove(l.Tags[2]))
	a.refuseTag(object{"op": "create", "id": protocol.NewID(), "name": "Yet another"}, "quota_full")

	// Requests are counted for each device.
	s.advance(time.Minute)
	for range 60 {
		a.do("POST", "/tags", object{}).refused(400, "invalid_request")
	}
	if r := a.do("POST", "/tags", object{}).refused(429, "rate_limited"); r.header.Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}
	b.do("POST", "/tags", object{}).refused(400, "invalid_request")
	for range 300 {
		a.tagsAfter(5501)
	}
	a.do("GET", "/tags", nil).refused(429, "rate_limited")
	b.tags("")
}

func TestTagsOfAnotherAccount(t *testing.T) {
	s := newServer(t)
	a, stranger := s.firstDevice(s.user()), s.firstDevice(s.user())
	onStranger := stranger.connect()
	tag := a.newTag("Work")
	theirs := stranger.newTag("Work")
	if tag.Revision != 1 || theirs.Revision != 1 {
		t.Errorf("revisions %d and %d, want each account's own", tag.Revision, theirs.Revision)
	}
	stranger.refuseTag(rename(tag, "Mine"), "not_found")
	stranger.refuseTag(remove(tag), "not_found")
	stranger.refuseTag(mergeInto(tag, theirs), "not_found")
	stranger.refuseTag(mergeInto(theirs, tag), "not_found")
	// The same ID in two accounts is two tags.
	if got := stranger.changeTag(object{"op": "create", "id": tag.ID, "name": "Copy"}); got.ID != tag.ID || got.Name != "Copy" {
		t.Errorf("an ID another account uses: %+v", got)
	}
	stranger.changeTag(object{"op": "delete", "id": tag.ID})
	if l := a.tagsAfter(0); l.Revision != 1 || describe(l.Tags) != "Work:live" {
		t.Errorf("the other account's list: %+v", l)
	}
	if m := onStranger.wait("tags", nil); m["revision"] != 1.0 {
		t.Errorf("the stranger heard %v first, want its own change", m)
	}
}

func TestTagEvents(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	waiting := s.waitingDevice(a.username)
	onA, onB, onWaiting := a.connect(), b.connect(), waiting.connect()

	tag := a.newTag("Work")
	for who, e := range map[string]*events{"the device itself": onA, "the other one": onB} {
		if m := e.wait("tags", nil); len(m) != 2 || m["revision"] != 1.0 {
			t.Errorf("%s heard %v", who, m)
		}
	}
	// One event for a request, and none if nothing changed.
	a.changeTag(rename(tag, "Work"))
	a.refuseTag(rename(tag, ""), "invalid_request")
	a.changeTags(rename(tag, "Job"), rename(tag, "Work"), object{"op": "create", "id": protocol.NewID(), "name": "Home"})
	a.do("PATCH", "/account", object{"default_destination": nil}).ok(200, nil)
	if m := onB.next(); m["type"] != "tags" || m["revision"] != 4.0 {
		t.Errorf("b heard %v, want tags at 4", m)
	}
	if m := onB.next(); m["type"] != "account" {
		t.Errorf("b heard %v, want account", m)
	}
	select {
	case m := <-onWaiting.messages:
		t.Errorf("a waiting device heard %v", m)
	default:
	}
}

func TestForgettingTags(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	stranger := s.firstDevice(s.user())
	theirs := stranger.newTag("Theirs")
	stranger.changeTag(remove(theirs))
	one, two, three, live := a.newTag("one"), a.newTag("two"), a.newTag("three"), a.newTag("live") // 1 to 4
	a.changeTag(mergeInto(one, two))                                                               // 5

	s.advance(goneTagTTL - time.Hour)
	a.login(a.username) // its session ran out
	a.register(nil)
	s.v1.Cleanup(context.Background())
	if l := a.tagsAfter(4); l.Complete || describe(l.Tags, two) != "one:merged>two" {
		t.Errorf("before its time: %+v", l)
	}
	a.changeTag(remove(two)) // 6
	s.advance(2 * time.Hour)
	s.v1.Cleanup(context.Background())

	// "one" is forgotten, the last change to it was 5.
	if l := a.tagsAfter(4); !l.Complete || l.Revision != 6 || describe(l.Tags) != "three:live live:live" {
		t.Errorf("from before a forgotten change: %+v", l)
	}
	if l := a.tagsAfter(5); l.Complete || describe(l.Tags) != "two:deleted" {
		t.Errorf("from just after it: %+v", l)
	}
	a.refuseTag(rename(one, "again"), "not_found")
	a.changeTag(remove(three)) // 7

	// Nothing is lost by a second look, and tags that live never go.
	s.v1.Cleanup(context.Background())
	if l := a.tagsAfter(5); l.Complete || describe(l.Tags) != "two:deleted three:deleted" {
		t.Errorf("after another cleanup: %+v", l)
	}
	s.advance(goneTagTTL)
	a.login(a.username)
	a.register(nil)
	s.v1.Cleanup(context.Background())
	if l := a.tagsAfter(6); !l.Complete || l.Revision != 7 || len(l.Tags) != 1 || l.Tags[0].ID != live.ID {
		t.Errorf("in the end: %+v", l)
	}
	if l := a.tagsAfter(7); l.Complete || len(l.Tags) != 0 {
		t.Errorf("a device that missed nothing: %+v", l)
	}
	if got := a.newTag("one"); got.Revision != 8 {
		t.Errorf("the next revision is %d, want 8", got.Revision)
	}
}

// becomes works out from a whole list what an item's tag is now, or nil if the item loses it.
func becomes(list storage.TagList, id protocol.ID) *protocol.ID {
	listed := map[protocol.ID]storage.Tag{}
	for _, tag := range list.Tags {
		listed[tag.ID] = tag
	}
	if into := listed[id].MergedInto; into != nil {
		id = *into
	}
	if listed[id].State != "live" {
		return nil
	}
	return &id
}

// A device that was away for too long still learns of the merges the server knows.
func TestMergesInAWholeList(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	old, one, two, three := a.newTag("old"), a.newTag("one"), a.newTag("two"), a.newTag("three")
	four, five := a.newTag("four"), a.newTag("five")
	seen := a.tags("").Revision
	a.changeTag(remove(old))
	s.advance(goneTagTTL)
	a.login(a.username) // its session ran out
	a.register(nil)
	s.v1.Cleanup(context.Background())

	a.changeTags(mergeInto(one, two), mergeInto(two, three), mergeInto(four, five))
	l := a.tagsAfter(seen)
	if got := describe(l.Tags); !l.Complete || got != "three:live five:live two:merged>three one:merged>three four:merged>five" {
		t.Errorf("after being away: complete %v, %s", l.Complete, got)
	}
	for _, tag := range []storage.Tag{one, two, three} {
		if now := becomes(l, tag.ID); now == nil || *now != three.ID {
			t.Errorf("%s became %v, want three", tag.Name, now)
		}
	}
	if now := becomes(l, old.ID); now != nil {
		t.Errorf("a deleted tag became %s", now)
	}

	// A merged tag whose target was deleted later stays in the list, but the target doesn't.
	a.changeTag(remove(five))
	for _, l := range []storage.TagList{a.tagsAfter(seen), a.tags("")} {
		if got := describe(l.Tags, five); !l.Complete || got != "three:live two:merged>three one:merged>three four:merged>five" {
			t.Errorf("after deleting a target: complete %v, %s", l.Complete, got)
		}
		for _, tag := range []storage.Tag{four, five} {
			if now := becomes(l, tag.ID); now != nil {
				t.Errorf("%s became %s, want nothing", tag.Name, now)
			}
		}
	}
	// One that missed nothing forgotten is told of both.
	if got := describe(a.tagsAfter(l.Revision-1).Tags, five); got != "four:merged>five five:deleted" {
		t.Errorf("the last changes: %s", got)
	}
}

// A tag is forgotten with those merged into it, even if the clock was set back in between.
func TestForgettingMergedTagsWithTheirs(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	one, two := a.newTag("one"), a.newTag("two")
	a.changeTags(mergeInto(one, two), remove(two))
	s.exec(`UPDATE tags SET changed_at = $1 WHERE id = $2`, s.now().Add(-goneTagTTL), two.ID[:])
	s.v1.Cleanup(context.Background())
	if l := a.tagsAfter(3); !l.Complete || len(l.Tags) != 0 {
		t.Errorf("after forgetting: %+v", l)
	}
	if l := a.tagsAfter(4); l.Complete || len(l.Tags) != 0 {
		t.Errorf("after the last change: %+v", l)
	}
	a.refuseTag(rename(one, "x"), "not_found")
}

func TestTagsOfAResetOrDeletedAccount(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	kept := a.newTag("Kept")
	a.changeTag(remove(a.newTag("Gone")))
	code := s.reset(a.username)
	s.v1.Cleanup(context.Background())
	d := s.newDevice()
	d.signedIn(d.useCode(a.username, code, newPassword).ok(200, nil))
	d.register(nil)
	if l := d.tagsAfter(0); l.Complete || l.Revision != 3 || describe(l.Tags) != "Kept:live Gone:deleted" || l.Tags[0].ID != kept.ID {
		t.Errorf("after a reset: %+v", l)
	}
	b.do("GET", "/tags", nil).refused(401, "signed_out")

	bystander := s.firstDevice(s.user())
	bystander.newTag("Theirs")
	d.changeTag(mergeInto(d.newTag("More"), kept))
	d.do("DELETE", "/account", object{"password": newPassword}).ok(204, nil)
	var left int
	if err := s.pool.QueryRow(t.Context(), `SELECT count(*) FROM tags`).Scan(&left); err != nil || left != 1 {
		t.Errorf("%d tags are left (%v), want only the other account's", left, err)
	}
}

func TestRemovedDevicesCantTouchTags(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	tag := a.newTag("Work")
	caller, err := s.storage.Authenticate(t.Context(), storage.HashToken(b.token))
	if err != nil {
		t.Fatal(err)
	}
	a.revoke(b.id)
	b.do("GET", "/tags", nil).refused(403, "device_revoked")
	b.do("POST", "/tags", object{"changes": []object{remove(tag)}}).refused(403, "device_revoked")

	// Even when it was removed after its request began.
	raw, _ := json.Marshal(remove(tag))
	var refused *storage.Refusal
	if _, err := s.storage.ChangeTags(t.Context(), caller, []json.RawMessage{raw}); !errors.As(err, &refused) || refused.Code != storage.DeviceRevoked {
		t.Errorf("a device removed meanwhile: %v", err)
	}
	if l := a.tags(""); l.Revision != 1 {
		t.Errorf("a removed device changed the tags: %+v", l)
	}
}

// The rules hold in the database, whatever writes to it.
func TestTagRulesInTheDatabase(t *testing.T) {
	s := newServer(t)
	a, stranger := s.firstDevice(s.user()), s.firstDevice(s.user())
	tag, theirs := a.newTag("Work"), stranger.newTag("Other")
	insert := func(name string, color *string, state string, into []byte, revision int) error {
		id := protocol.NewID()
		_, err := s.pool.Exec(t.Context(),
			`INSERT INTO tags (account_id, id, name, lower_name, color, pinned, state, merged_into, revision, changed_at)
             VALUES ($1, $2, $3, lower($3), $4, false, $5, $6, $7, now())`, a.account[:], id[:], name, color, state, into, revision)
		return err
	}
	red, bad := "red", "Not a color"
	for what, err := range map[string]error{
		"two live tags with one name":   insert("WORK", nil, "live", nil, 10),
		"two tags with one revision":    insert("Else", nil, "live", nil, 1),
		"merged into nothing":           insert("Else", nil, "merged", nil, 11),
		"live and merged":               insert("Else", nil, "live", tag.ID[:], 12),
		"merged into another account's": insert("Else", nil, "merged", theirs.ID[:], 13),
		"an unknown state":              insert("Else", nil, "lost", nil, 14),
		"no name":                       insert("", nil, "live", nil, 15),
		"a name that's too long":        insert(strings.Repeat("é", 51), nil, "live", nil, 16),
		"a color of another form":       insert("Else", &bad, "live", nil, 17),
	} {
		if pgErr := (*pgconn.PgError)(nil); !errors.As(err, &pgErr) || !strings.HasPrefix(pgErr.Code, "23") {
			t.Errorf("%s: %v, want a constraint to refuse it", what, err)
		}
	}
	if err := insert("Work", &red, "deleted", nil, 18); err != nil {
		t.Errorf("a gone tag with a live one's name: %v", err)
	}
	if err := insert("Work", nil, "merged", tag.ID[:], 19); err != nil {
		t.Errorf("a merged tag with a live one's name: %v", err)
	}
}

// follower keeps a list of tags like a device that only ever asks for what changed.
type follower struct {
	revision int64
	tags     map[protocol.ID]storage.Tag
}

func (f *follower) apply(list storage.TagList) {
	if list.Complete {
		clear(f.tags)
	}
	for _, tag := range list.Tags {
		f.tags[tag.ID] = tag
	}
	f.revision = list.Revision
}

// Many devices change the same few tags at once, while others follow along.
func TestTagsUnderConcurrency(t *testing.T) {
	s := newServer(t)
	a, b := s.pair()
	var callers []storage.Caller
	for _, d := range []*device{a, b, s.addByQR(a)} {
		c, err := s.storage.Authenticate(t.Context(), storage.HashToken(d.token))
		if err != nil {
			t.Fatal(err)
		}
		callers = append(callers, c)
	}
	ids := make([]protocol.ID, 200)
	for i := range ids {
		ids[i] = protocol.NewID()
	}
	randomChange := func() json.RawMessage {
		id, name := ids[rand.IntN(len(ids))], fmt.Sprintf("Tag %d", rand.IntN(300))
		change := object{"op": "create", "id": id, "name": name}
		switch n := rand.IntN(40); {
		case n < 20:
			change = object{"op": "change", "id": id, "name": name, "pinned": rand.IntN(2) == 0}
		case n < 23:
			change = object{"op": "merge", "id": id, "into": ids[rand.IntN(len(ids))]}
		case n < 25:
			change = object{"op": "delete", "id": id}
		}
		raw, _ := json.Marshal(change)
		return raw
	}

	var writers, readers sync.WaitGroup
	done := make(chan struct{})
	followers := make([]follower, 3)
	for i := range followers {
		f := &followers[i]
		f.tags = map[protocol.ID]storage.Tag{}
		readers.Go(func() {
			for last := false; !last; {
				select {
				case <-done:
					last = true // once more, for what came after the last look
				default:
				}
				list, err := s.storage.Tags(context.Background(), a.account, &f.revision)
				if err != nil || list.Complete || list.Revision < f.revision {
					t.Errorf("following from %d: %v, complete %v, revision %d", f.revision, err, list.Complete, list.Revision)
					return
				}
				for _, tag := range list.Tags {
					if tag.Revision <= f.revision || tag.Revision > list.Revision {
						t.Errorf("a list from %d to %d holds a change %d", f.revision, list.Revision, tag.Revision)
					}
				}
				f.apply(list)
			}
		})
	}
	var mu sync.Mutex
	told := map[protocol.ID]int64{} // the latest revision of each tag that a writer was told about
	for w := range 24 {
		writers.Go(func() {
			for range 25 {
				var changes []json.RawMessage
				for range 1 + rand.IntN(5) {
					changes = append(changes, randomChange())
				}
				out, err := s.storage.ChangeTags(context.Background(), callers[w%len(callers)], changes)
				if err != nil || len(out.Results) != len(changes) {
					t.Errorf("a request failed: %v", err)
					return
				}
				mu.Lock()
				for i, r := range out.Results {
					if r.Refused == nil && r.Tag == nil {
						t.Errorf("no answer to %s", changes[i])
					} else if r.Refused == nil {
						told[r.Tag.ID] = max(told[r.Tag.ID], r.Tag.Revision)
					}
				}
				mu.Unlock()
			}
		})
	}
	writers.Wait()
	close(done)
	readers.Wait()

	whole, err := s.storage.Tags(t.Context(), a.account, nil)
	if err != nil {
		t.Fatal(err)
	}
	truth := map[protocol.ID]storage.Tag{}
	rows, _ := s.pool.Query(t.Context(), `SELECT revision, state, id, merged_into FROM tags WHERE account_id = $1`, a.account[:])
	var highest int64
	for rows.Next() {
		var tag storage.Tag
		var id, into []byte
		if err := rows.Scan(&tag.Revision, &tag.State, &id, &into); err != nil {
			t.Fatal(err)
		}
		if into != nil {
			tag.MergedInto = (*protocol.ID)(into)
		}
		truth[protocol.ID(id)] = tag
		highest = max(highest, tag.Revision)
	}
	if rows.Err() != nil || highest != whole.Revision || highest == 0 {
		t.Errorf("the last change is %d and the account's revision %d (%v)", highest, whole.Revision, rows.Err())
	}
	states := map[string]int{}
	for id, tag := range truth {
		states[tag.State]++
		if tag.MergedInto != nil && truth[*tag.MergedInto].State == "merged" {
			t.Errorf("%s was merged into a tag that was merged itself", id)
		}
	}
	if states["live"] == 0 || states["deleted"] == 0 || states["merged"] == 0 {
		t.Errorf("the changes left %v, too little to prove anything", states)
	}
	for id, revision := range told {
		if truth[id].Revision < revision {
			t.Errorf("%s is at %d, but a device was told %d", id, truth[id].Revision, revision)
		}
	}
	names := map[string]bool{}
	for _, tag := range whole.Tags {
		if tag.State == "live" {
			names[strings.ToLower(tag.Name)] = true
		}
	}
	if len(names) != states["live"] || len(whole.Tags) != states["live"]+states["merged"] {
		t.Errorf("a whole list of %d with %d live names, but there are %v", len(whole.Tags), len(names), states)
	}
	for i, f := range followers {
		got := map[protocol.ID]string{}
		want := map[protocol.ID]string{}
		for id, tag := range f.tags {
			got[id] = fmt.Sprint(tag.Revision, tag.State, tag.MergedInto)
		}
		for id, tag := range truth {
			want[id] = fmt.Sprint(tag.Revision, tag.State, tag.MergedInto)
		}
		if !maps.Equal(got, want) {
			t.Errorf("follower %d ended with\n%v\nwant\n%v", i, got, want)
		}
	}
}

// While tags are being forgotten, a list either still has them or says that it's complete.
func TestReadingTagsWhileSomeAreForgotten(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	revision := int64(0)
	for range 150 {
		revision++
		id := protocol.NewID()
		s.exec(`INSERT INTO tags (account_id, id, name, lower_name, pinned, state, revision, changed_at)
		        VALUES ($1, $2, 'x', 'x', false, 'deleted', $3, $4)`, a.account[:], id[:], revision, s.now().Add(-goneTagTTL))
		s.exec(`UPDATE accounts SET tags_revision = $2 WHERE id = $1`, a.account[:], revision)
		var wg sync.WaitGroup
		wg.Go(func() {
			if err := s.storage.ForgetTags(context.Background()); err != nil {
				t.Error(err)
			}
		})
		for range 6 {
			wg.Go(func() {
				for range 4 {
					after := revision - 1
					l, err := s.storage.Tags(context.Background(), a.account, &after)
					if err != nil || l.Revision != revision || !l.Complete && len(l.Tags) != 1 {
						t.Errorf("from %d: %+v, %v", after, l, err)
					}
				}
			})
		}
		wg.Wait()
	}
}

// Whoever reads while a change is being committed doesn't see its revision before the change itself.
func TestReadingTagsDuringAChange(t *testing.T) {
	s := newServer(t)
	a := s.firstDevice(s.user())
	first := a.newTag("First")
	tx, err := s.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	// The first half of what a change does, held open.
	if _, err := tx.Exec(t.Context(), `SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, a.account[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), `UPDATE tags SET revision = 2, name = 'Second' WHERE id = $1`, first.ID[:]); err != nil {
		t.Fatal(err)
	}
	if l := a.tagsAfter(1); l.Revision != 1 || len(l.Tags) != 0 { // and it doesn't wait
		t.Errorf("before the commit: %+v", l)
	}
	later := make(chan tagAnswer)
	go func() {
		var answer tagAnswer
		json.Unmarshal(a.do("POST", "/tags", object{"changes": []object{{"op": "create", "id": protocol.NewID(), "name": "Third"}}}).body, &answer)
		later <- answer
	}()
	select {
	case answer := <-later:
		t.Errorf("a second change overtook the first: %+v", answer)
	case <-time.After(300 * time.Millisecond):
	}
	if _, err := tx.Exec(t.Context(), `UPDATE accounts SET tags_revision = 2 WHERE id = $1`, a.account[:]); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if answer := <-later; answer.Revision != 3 {
		t.Errorf("the second change took revision %d, want 3", answer.Revision)
	}
	if l := a.tagsAfter(1); describe(l.Tags) != "Second:live Third:live" || l.Revision != 3 {
		t.Errorf("after both: %+v", l)
	}
}
