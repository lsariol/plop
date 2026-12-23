package site

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/lsariol/plop/web"
)

func versionedHandler() *Handler {
	return &Handler{webVersion: "abc12345", pages: renderPages("abc12345", "v1.2.3")}
}

func get(h http.Handler, url string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
	return rec
}

// Every script, style and picture of a page belongs to the page's build, so a new page never runs an old script.
func TestPagesCarryVersion(t *testing.T) {
	h := versionedHandler()
	ref := regexp.MustCompile(`(?:href|src|srcset)="(/static/[^"]*)"`)
	for name := range h.pages {
		rec := get(h.page(name), "/")
		if ct := rec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
			t.Errorf("%s: Content-Type = %q", name, ct)
		}
		refs := ref.FindAllStringSubmatch(rec.Body.String(), -1)
		if len(refs) == 0 {
			t.Errorf("%s: no static references found", name)
		}
		for _, m := range refs {
			file, ok := strings.CutPrefix(m[1], "/static/abc12345/")
			// The installed app is known by its manifest's address.
			if !ok && m[1] != "/static/manifest.json" {
				t.Errorf("%s: %s has no version", name, m[1])
			}
			if ok {
				if _, err := fs.Stat(web.Files, file); err != nil {
					t.Errorf("%s: %v", name, err)
				}
			}
		}
	}
}

func TestPagesCarryRelease(t *testing.T) {
	for release, want := range map[string]string{
		"v0.5.0": "0.5.0", "1.20.3": "1.20.3", "dev": "99.0.0-dev", "3fa1b2c": "99.0.0-dev", "v0.5.0-rc.1": "99.0.0-dev",
	} {
		page := string(renderPages("abc12345", release)["app.html"])
		if !strings.Contains(page, `<meta name="plop-version" content="`+want+`">`) {
			t.Errorf("release %q: the page doesn't say %q", release, want)
		}
	}
}

func TestStaticFiles(t *testing.T) {
	files := http.StripPrefix("/static/", versionedHandler().staticFiles())
	for _, tt := range []struct {
		url    string
		status int
		cache  string
	}{
		{"/static/abc12345/js/ui/app.js", http.StatusOK, "public, max-age=31536000, immutable"},
		{"/static/manifest.json", http.StatusOK, "no-cache"},
		{"/static/icons/icon-192.png", http.StatusOK, "no-cache"},
		{"/static/00000000/js/ui/app.js", http.StatusNotFound, ""},
		{"/static/abc12345/js/ui/none.js", http.StatusNotFound, ""},
		{"/static/js/", http.StatusNotFound, ""},
		{"/static/app.html", http.StatusNotFound, ""},
	} {
		rec := get(files, tt.url)
		if rec.Code != tt.status {
			t.Errorf("%s: status %d, want %d", tt.url, rec.Code, tt.status)
		}
		if got := rec.Header().Get("Cache-Control"); tt.status == http.StatusOK && got != tt.cache {
			t.Errorf("%s: Cache-Control = %q, want %q", tt.url, got, tt.cache)
		} else if tt.status != http.StatusOK && strings.Contains(got, "immutable") {
			t.Errorf("%s: a missing file may be cached: %q", tt.url, got)
		}
	}
}

func TestServiceWorkerCarriesVersion(t *testing.T) {
	body := get(http.HandlerFunc(versionedHandler().ServeServiceWorker), "/sw.js").Body.String()
	if strings.Contains(body, "__BUILD__") || strings.Contains(body, "__FILES__") || !strings.Contains(body, "const BUILD = 'abc12345';") {
		t.Error("sw.js doesn't carry the build")
	}
	if want := "setClientName('web/" + clientRelease("") + "');"; !strings.Contains(body, want) {
		t.Errorf("sw.js doesn't say %s", want)
	}
	for _, m := range regexp.MustCompile(`from '(/static/[^']*)'`).FindAllStringSubmatch(body, -1) {
		if !strings.Contains(body, `"`+m[1]+`"`) {
			t.Errorf("sw.js imports %s, but doesn't keep it", m[1])
		}
	}
	for _, file := range []string{"/static/abc12345/style.css", "/static/abc12345/js/ui/app.js", "/static/abc12345/js/engine/outbox.js", "/static/abc12345/icons/logo.svg", "/static/abc12345/icons/logo-inverted.svg", "/static/abc12345/fonts/figtree.woff2"} {
		if !strings.Contains(body, `"`+file+`"`) {
			t.Errorf("sw.js doesn't keep %s", file)
		}
	}
}

// What an installed app is known by must never change, or a phone would keep the old app beside a new one.
func TestInstalledAppKeepsItsIdentity(t *testing.T) {
	manifest, err := fs.ReadFile(web.Files, "manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"start_url": "/app"`, `"scope": "/"`} {
		if !strings.Contains(string(manifest), want) {
			t.Errorf("the manifest doesn't say %s", want)
		}
	}
	if strings.Contains(string(manifest), `"id"`) {
		t.Error("the manifest has an id, which the installed app doesn't know")
	}
}

// The setup manifest has no start_url, so an iPhone's icon opens the page's address and the code in it.
func TestSetupManifestIsTheManifestWithoutAStart(t *testing.T) {
	read := func(name string) map[string]any {
		raw, err := fs.ReadFile(web.Files, name)
		if err != nil {
			t.Fatal(err)
		}
		var manifest map[string]any
		if err := json.Unmarshal(raw, &manifest); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return manifest
	}
	want := read("manifest.json")
	want["id"] = want["start_url"]
	delete(want, "start_url")
	if got := read("manifest-setup.json"); !reflect.DeepEqual(got, want) {
		t.Errorf("manifest-setup.json is %v, want %v", got, want)
	}
}

// The browser's own surfaces can't read the stylesheet, so their colors are written in the pages again.
func TestBrowserColorsAreTheStylesheets(t *testing.T) {
	css, err := fs.ReadFile(web.Files, "style.css")
	if err != nil {
		t.Fatal(err)
	}
	for name, variable := range map[string]string{"app.html": "surface", "phone.html": "surface", "home.html": "bg"} {
		colors := regexp.MustCompile(`--`+variable+`: (#[0-9A-F]{6});`).FindAllSubmatch(css, -1)
		if len(colors) != 2 {
			t.Fatalf("style.css has --%s %d times, want one for each theme", variable, len(colors))
		}
		for i, theme := range []string{"light", "dark"} {
			want := fmt.Sprintf(`<meta name="theme-color" media="(prefers-color-scheme: %s)" content="%s">`, theme, colors[i][1])
			if !strings.Contains(string(versionedHandler().pages[name]), want) {
				t.Errorf("%s doesn't have %s", name, want)
			}
		}
	}
}

func TestPagesAreServed(t *testing.T) {
	mux := http.NewServeMux()
	RegisterRoutes(mux, versionedHandler())
	for path, want := range map[string]string{"/": "Plop", "/app": "Plop", "/phone": "home screen", "/app/version": "abc12345"} {
		rec := get(Middleware("", slog.New(slog.DiscardHandler), mux), path)
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s: status %d, Cache-Control %q", path, rec.Code, rec.Header().Get("Cache-Control"))
		}
	}
}
