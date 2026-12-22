package main

import (
	"encoding/xml"
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// fine is how many samples a pixel has in each direction.
const fine = 8

// drawing is an SVG file as Plop's icons are written: a rounded square and a group of paths.
type drawing struct {
	Square struct {
		Side   float64 `xml:"width,attr"`
		Corner float64 `xml:"rx,attr"`
		Fill   string  `xml:"fill,attr"`
	} `xml:"rect"`
	Group struct {
		Transform string `xml:"transform,attr"`
		Fill      string `xml:"fill,attr"`
		Paths     []struct {
			Data        string  `xml:"d,attr"`
			Fill        string  `xml:"fill,attr"`
			StrokeWidth float64 `xml:"stroke-width,attr"`
		} `xml:"path"`
	} `xml:"g"`
}

func read(path string) (drawing, error) {
	var d drawing
	data, err := os.ReadFile(path)
	if err != nil {
		return d, err
	}
	if err := xml.Unmarshal(data, &d); err != nil {
		return d, fmt.Errorf("%s: %w", path, err)
	}
	if d.Square.Side == 0 || len(d.Group.Paths) == 0 {
		return d, fmt.Errorf("%s: expected a square and a group of paths", path)
	}
	return d, nil
}

// raster draws an icon px pixels wide. A full one has no rounded corners, for devices that round it
// themselves, and its splash is scaled by the given factor around the middle.
func (d drawing) raster(px int, full bool, splash float64) image.Image {
	unit := float64(px*fine) / d.Square.Side
	middle := d.Square.Side / 2
	place := transform(d.Group.Transform)
	marks := newMask(px * fine)
	for _, p := range d.Group.Paths {
		var outlines [][]point
		for _, line := range outline(p.Data) {
			for i, at := range line {
				at = place.apply(at)
				line[i] = point{(middle + (at.x-middle)*splash) * unit, (middle + (at.y-middle)*splash) * unit}
			}
			outlines = append(outlines, line)
		}
		marks.fill(outlines)
		if p.StrokeWidth > 0 {
			for _, line := range outlines {
				marks.stroke(line, p.StrokeWidth/2*place.scale*splash*unit)
			}
		}
	}

	corner := d.Square.Corner
	if full {
		corner = 0
	}
	square := newMask(px * fine)
	square.fill([][]point{roundedSquare(d.Square.Side*unit, corner*unit)})

	ink := d.Group.Fill
	if ink == "" {
		ink = d.Group.Paths[0].Fill
	}
	back, front := rgb(d.Square.Fill), rgb(ink)
	img := image.NewNRGBA(image.Rect(0, 0, px, px))
	for y := range px {
		for x := range px {
			covered, marked := square.count(x, y), marks.count(x, y)
			if covered == 0 {
				continue
			}
			share := float64(marked) / float64(covered)
			mix := func(a, b uint8) uint8 { return uint8(math.Round(float64(a)*(1-share) + float64(b)*share)) }
			img.SetNRGBA(x, y, color.NRGBA{
				mix(back.R, front.R), mix(back.G, front.G), mix(back.B, front.B),
				uint8(math.Round(float64(covered) * 255 / (fine * fine))),
			})
		}
	}
	return img
}

func rgb(hex string) color.NRGBA {
	n, err := strconv.ParseUint(strings.TrimPrefix(hex, "#"), 16, 32)
	if err != nil {
		panic(fmt.Errorf("the color %q: %w", hex, err))
	}
	return color.NRGBA{uint8(n >> 16), uint8(n >> 8), uint8(n), 255}
}

// ─── Paths ──────────────────────────────────────────────────────────────────

type point struct{ x, y float64 }

// matrix scales and then moves, which is all the icons' groups do.
type matrix struct{ scale, x, y float64 }

func (m matrix) apply(p point) point { return point{p.x*m.scale + m.x, p.y*m.scale + m.y} }

var transformStep = regexp.MustCompile(`(translate|scale)\(([^)]*)\)`)

func transform(text string) matrix {
	m := matrix{scale: 1}
	for _, step := range transformStep.FindAllStringSubmatch(text, -1) {
		n := numbers(step[2])
		if step[1] == "scale" {
			m.scale *= n[0]
		} else {
			m.x += n[0] * m.scale
			m.y += n[1] * m.scale
		}
	}
	return m
}

var number = regexp.MustCompile(`-?[0-9.]+`)

func numbers(text string) (values []float64) {
	for _, s := range number.FindAllString(text, -1) {
		n, err := strconv.ParseFloat(s, 64)
		if err != nil {
			panic(err)
		}
		values = append(values, n)
	}
	return values
}

var pathStep = regexp.MustCompile(`([A-Za-z])([^A-Za-z]*)`)

// outline turns a path into closed polygons. It knows the commands the icons use: M, C and Z.
func outline(path string) (lines [][]point) {
	for _, step := range pathStep.FindAllStringSubmatch(path, -1) {
		n := numbers(step[2])
		switch step[1] {
		case "M":
			lines = append(lines, []point{{n[0], n[1]}})
		case "C":
			line := &lines[len(lines)-1]
			for c := range slices.Chunk(n, 6) {
				*line = append(*line, curve((*line)[len(*line)-1], point{c[0], c[1]}, point{c[2], c[3]}, point{c[4], c[5]})...)
			}
		case "Z":
		default:
			panic(fmt.Errorf("unknown path command %q", step[1]))
		}
	}
	return lines
}

func curve(a, b, c, d point) (line []point) {
	const steps = 48
	for i := 1; i <= steps; i++ {
		t := float64(i) / steps
		u := 1 - t
		at := func(a, b, c, d float64) float64 { return u*u*u*a + 3*u*u*t*b + 3*u*t*t*c + t*t*t*d }
		line = append(line, point{at(a.x, b.x, c.x, d.x), at(a.y, b.y, c.y, d.y)})
	}
	return line
}

func circle(center point, radius, from, to float64) (line []point) {
	const steps = 32
	for i := range steps + 1 {
		sin, cos := math.Sincos(from + (to-from)*float64(i)/steps)
		line = append(line, point{center.x + radius*cos, center.y + radius*sin})
	}
	return line
}

func roundedSquare(side, corner float64) (line []point) {
	for i, c := range []point{{side - corner, side - corner}, {corner, side - corner}, {corner, corner}, {side - corner, corner}} {
		from := float64(i) * math.Pi / 2
		line = append(line, circle(c, corner, from, from+math.Pi/2)...)
	}
	return line
}

// ─── Filling ────────────────────────────────────────────────────────────────

// mask says which samples of a square picture are inside a shape.
type mask struct {
	side    int
	samples []bool
}

func newMask(side int) mask { return mask{side, make([]bool, side*side)} }

// fill adds the inside of one shape's polygons, by the nonzero rule as in SVG.
func (m mask) fill(polygons [][]point) {
	type crossing struct {
		x   float64
		way int
	}
	rows := make([][]crossing, m.side)
	for _, line := range polygons {
		for i, a := range line {
			b, way := line[(i+1)%len(line)], 1
			if a.y > b.y {
				a, b, way = b, a, -1
			}
			for y := max(0, int(math.Ceil(a.y-0.5))); y < m.side && float64(y)+0.5 < b.y; y++ {
				x := a.x + (float64(y)+0.5-a.y)/(b.y-a.y)*(b.x-a.x)
				rows[y] = append(rows[y], crossing{x, way})
			}
		}
	}
	for y, row := range rows {
		slices.SortFunc(row, func(a, b crossing) int {
			switch {
			case a.x < b.x:
				return -1
			case a.x > b.x:
				return 1
			}
			return 0
		})
		winding := 0
		for i, c := range row {
			winding += c.way
			if winding == 0 {
				continue
			}
			for x := max(0, int(math.Ceil(c.x-0.5))); x < m.side && float64(x)+0.5 < row[i+1].x; x++ {
				m.samples[y*m.side+x] = true
			}
		}
	}
}

// stroke adds a line of the given half width along a polygon's edge, with round corners.
func (m mask) stroke(line []point, half float64) {
	for i, a := range line {
		b := line[(i+1)%len(line)]
		m.fill([][]point{circle(a, half, 0, 2*math.Pi)})
		length := math.Hypot(b.x-a.x, b.y-a.y)
		if length == 0 {
			continue
		}
		dx, dy := (b.y-a.y)/length*half, (a.x-b.x)/length*half
		m.fill([][]point{{{a.x + dx, a.y + dy}, {b.x + dx, b.y + dy}, {b.x - dx, b.y - dy}, {a.x - dx, a.y - dy}}})
	}
}

// count returns how many of a pixel's samples are inside.
func (m mask) count(x, y int) (n int) {
	for row := y * fine; row < (y+1)*fine; row++ {
		for _, inside := range m.samples[row*m.side+x*fine : row*m.side+(x+1)*fine] {
			if inside {
				n++
			}
		}
	}
	return n
}
