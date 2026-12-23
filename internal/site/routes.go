package site

import "net/http"

func RegisterRoutes(mux *http.ServeMux, h *Handler) {
	mux.Handle("GET /{$}", h.page("home.html"))
	mux.Handle("GET /app", h.page("app.html"))
	mux.Handle("GET /phone", h.page("phone.html"))
	mux.HandleFunc("GET /app/version", h.ServeWebVersion)
	mux.Handle("GET /static/", http.StripPrefix("/static/", h.staticFiles()))
	// Served from the root, so its scope is the whole app, by a handler that fills in the build.
	mux.HandleFunc("GET /sw.js", h.ServeServiceWorker)
	mux.HandleFunc("GET /health", h.Health)
}
