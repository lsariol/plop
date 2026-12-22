package main

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const (
	side   = 512.0 // of the square the logo is drawn on
	middle = side / 2
	corner = 112.0 // the radius of rounded corners
)

type palette map[string]string

func (p palette) rgba(name string) color.NRGBA {
	n, err := strconv.ParseUint(strings.TrimPrefix(p[name], "#"), 16, 32)
	if err != nil {
		panic(fmt.Errorf("the color --%s: %w", name, err))
	}
	return color.NRGBA{uint8(n >> 16), uint8(n >> 8), uint8(n), 255}
}

// svg writes a drawing as a picture with rounded corners.
func svg(d drawing, p palette) string {
	var b strings.Builder
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="%g" fill="%s"/>`, corner, p["icon-bg"])
	fmt.Fprintf(&b, `<g transform="translate(256 256) scale(%g) translate(-256 -%g)">`, d.scale, d.centerY)
	for _, s := range d.shapes {
		path := fmt.Sprintf(`<path fill="%s" fill-rule="evenodd" d="%s"/>`, p[s.color], s.path)
		if s.gap > 0 {
			fmt.Fprintf(&b, `<path stroke="%s" stroke-width="%g" stroke-linejoin="round" d="%s"/>`, p["icon-bg"], 2*s.gap, s.path)
		}
		b.WriteString(path)
		if s.mirrored {
			fmt.Fprintf(&b, `<g transform="translate(512 0) scale(-1 1)">%s</g>`, path)
		}
	}
	b.WriteString("</g></svg>\n")
	return b.String()
}

type point struct{ x, y float64 }

var pathToken = regexp.MustCompile(`[A-Za-z]|-?[0-9.]+`)

// outline turns a path into closed polygons. It knows the commands the drawings use: M, C, Z, and
// a for half an ellipse whose ends are level.
func outline(path string) (polygons [][]point) {
	tokens := pathToken.FindAllString(path, -1)
	number := func() float64 {
		n, err := strconv.ParseFloat(tokens[0], 64)
		if err != nil {
			panic(fmt.Errorf("the path %q: %w", path, err))
		}
		tokens = tokens[1:]
		return n
	}
	var polygon []point
	for len(tokens) > 0 {
		command := tokens[0]
		tokens = tokens[1:]
		switch command {
		case "M":
			polygon = []point{{number(), number()}}
		case "C":
			a := polygon[len(polygon)-1]
			b, c, d := point{number(), number()}, point{number(), number()}, point{number(), number()}
			for i := 1; i <= 24; i++ {
				t := float64(i) / 24
				u := 1 - t
				wa, wb, wc, wd := u*u*u, 3*u*u*t, 3*u*t*t, t*t*t
				polygon = append(polygon, point{wa*a.x + wb*b.x + wc*c.x + wd*d.x, wa*a.y + wb*b.y + wc*c.y + wd*d.y})
			}
		case "a":
			rx, ry := number(), number()
			_, _, _ = number(), number(), number() // rotation and flags
			across := number()
			number()
			start := polygon[len(polygon)-1]
			for i := 1; i <= 60; i++ {
				angle := math.Pi * float64(i) / 60
				way := math.Copysign(1, across)
				polygon = append(polygon, point{start.x + way*rx*(1-math.Cos(angle)), start.y + way*ry*math.Sin(angle)})
			}
		case "Z":
			polygons = append(polygons, polygon)
		default:
			panic(fmt.Sprintf("the path %q: unknown command %s", path, command))
		}
	}
	return polygons
}

// inside uses the even-odd rule, so a polygon within another is a hole.
func inside(polygons [][]point, p point) bool {
	in := false
	for _, polygon := range polygons {
		for i, a := range polygon {
			b := polygon[(i+1)%len(polygon)]
			if (a.y > p.y) != (b.y > p.y) && p.x < a.x+(p.y-a.y)/(b.y-a.y)*(b.x-a.x) {
				in = !in
			}
		}
	}
	return in
}

// near reports whether a point is within reach of an outline.
func near(polygons [][]point, p point, reach float64) bool {
	for _, polygon := range polygons {
		for i, a := range polygon {
			b := polygon[(i+1)%len(polygon)]
			dx, dy := b.x-a.x, b.y-a.y
			t := 0.0
			if length := dx*dx + dy*dy; length > 0 {
				t = math.Max(0, math.Min(1, ((p.x-a.x)*dx+(p.y-a.y)*dy)/length))
			}
			ex, ey := p.x-a.x-t*dx, p.y-a.y-t*dy
			if ex*ex+ey*ey < reach*reach {
				return true
			}
		}
	}
	return false
}

// raster draws a picture of px pixels, taking 6 by 6 samples of each.
func raster(d drawing, p palette, px int, rounded bool) image.Image {
	const samples = 6
	outlines := make([][][]point, len(d.shapes))
	colors := make([]color.NRGBA, len(d.shapes))
	for i, s := range d.shapes {
		outlines[i], colors[i] = outline(s.path), p.rgba(s.color)
	}
	background := p.rgba("icon-bg")

	at := func(q point) (color.NRGBA, bool) {
		if rounded {
			x := math.Max(corner, math.Min(side-corner, q.x))
			y := math.Max(corner, math.Min(side-corner, q.y))
			if math.Hypot(q.x-x, q.y-y) > corner {
				return color.NRGBA{}, false
			}
		}
		q = point{(q.x-middle)/d.scale + middle, (q.y-middle)/d.scale + d.centerY}
		found := background
		for i, s := range d.shapes {
			switch {
			case inside(outlines[i], q), s.mirrored && inside(outlines[i], point{side - q.x, q.y}):
				found = colors[i]
			case s.gap > 0 && near(outlines[i], q, s.gap):
				found = background
			}
		}
		return found, true
	}

	img := image.NewNRGBA(image.Rect(0, 0, px, px))
	step := side / float64(px*samples)
	for y := range px {
		for x := range px {
			var r, g, b, n int
			for i := range samples * samples {
				q := point{(float64(x*samples+i%samples) + 0.5) * step, (float64(y*samples+i/samples) + 0.5) * step}
				if c, ok := at(q); ok {
					r, g, b, n = r+int(c.R), g+int(c.G), b+int(c.B), n+1
				}
			}
			if n > 0 {
				img.SetNRGBA(x, y, color.NRGBA{uint8(r / n), uint8(g / n), uint8(b / n), uint8(255 * n / (samples * samples))})
			}
		}
	}
	return img
}
