package web

import "embed"

//go:embed *.html *.css *.json sw.js js favicon.svg favicon.ico icons
var Files embed.FS
