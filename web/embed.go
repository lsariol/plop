package web

import "embed"

//go:embed *.html *.css *.json sw.js js favicon.svg favicon.ico icons fonts
var Files embed.FS
