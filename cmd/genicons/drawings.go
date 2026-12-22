package main

// The logo is drawn three times on a square of 512, with less detail the smaller it's shown.
// Below 65 pixels the thin rings run together, and below 28 the splash needs thicker shapes.

type shape struct {
	path     string
	color    string  // a color of the stylesheet
	gap      float64 // how wide a line of the background goes around it
	mirrored bool    // drawn a second time on the other side
}

type drawing struct {
	shapes  []shape
	scale   float64
	centerY float64 // the height in the drawing that ends up in the middle
}

const (
	ripple = "ripple"
	drop   = "drop"
)

var big = drawing{scale: 1.04, centerY: 289, shapes: []shape{
	{color: ripple, path: "M44 346a212 82 0 1 0 424 0a212 82 0 1 0 -424 0ZM80 338a176 58 0 1 0 352 0a176 58 0 1 0 -352 0Z"},
	{color: ripple, path: "M122 336a134 45 0 1 0 268 0a134 45 0 1 0 -268 0ZM150 330a106 28 0 1 0 212 0a106 28 0 1 0 -212 0Z"},
	{color: drop, gap: 15, path: "M256 150C234 150 219 165 219 186C219 204 230 214 230 238C231 276 214 304 178 318C166 323 167 335 180 340C222 354 290 354 332 340C345 335 346 323 334 318C298 304 281 276 282 238C282 214 293 204 293 186C293 165 278 150 256 150Z"},
	{color: drop, mirrored: true, path: "M106 236C84 228 62 204 66 184C70 164 98 162 108 180C117 196 116 220 106 236Z"},
	{color: drop, mirrored: true, path: "M41 256a13 13 0 1 0 26 0a13 13 0 1 0 -26 0Z"},
}}

var medium = drawing{scale: 1, centerY: 256, shapes: []shape{
	{color: ripple, path: "M20 346a236 112 0 1 0 472 0a236 112 0 1 0 -472 0ZM74 336a182 68 0 1 0 364 0a182 68 0 1 0 -364 0Z"},
	{color: drop, gap: 17, path: "M256 104C226 104 206 124 206 151C206 176 219 192 218 224C217 276 190 312 138 330C121 336 122 353 140 358C210 380 302 380 372 358C390 353 391 336 374 330C322 312 295 276 294 224C293 192 306 176 306 151C306 124 286 104 256 104Z"},
	{color: drop, mirrored: true, path: "M96 224C66 212 38 176 46 148C54 122 92 122 103 146C113 168 110 200 96 224Z"},
}}

var tiny = drawing{scale: 1, centerY: 256, shapes: []shape{
	{color: ripple, path: "M20 346a236 112 0 1 0 472 0a236 112 0 1 0 -472 0ZM88 336a168 52 0 1 0 336 0a168 52 0 1 0 -336 0Z"},
	{color: drop, gap: 20, path: "M256 60C208 60 180 90 180 128C180 164 202 184 200 222C197 274 168 306 118 324C94 333 96 358 120 365C206 390 306 390 392 365C416 358 418 333 394 324C344 306 315 274 312 222C310 184 332 164 332 128C332 90 304 60 256 60Z"},
	{color: drop, mirrored: true, path: "M34 150a42 42 0 1 0 84 0a42 42 0 1 0 -84 0Z"},
}}

// maskable keeps the ripple inside the circle that every phone shows, 80% as wide as the icon.
func maskable(d drawing) drawing {
	d.scale *= 0.88
	return d
}

// sized returns the drawing for an icon of px pixels.
func sized(px int) drawing {
	switch {
	case px >= 65:
		return big
	case px >= 28:
		return medium
	}
	return tiny
}
