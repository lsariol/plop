// genicons draws the logo in every size the web app needs, in the colors of its stylesheet. Run it from the project root.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/png"
	"log"
	"os"
	"regexp"
)

func main() {
	colors, err := stylesheetColors("web/style.css")
	if err != nil {
		log.Fatal(err)
	}

	for _, icon := range []struct {
		path    string
		px      int
		drawing drawing
		rounded bool
	}{
		{"web/icons/icon-192.png", 192, big, true},
		{"web/icons/icon-512.png", 512, big, true},
		{"web/icons/maskable-512.png", 512, maskable(big), false},
		{"web/icons/apple-touch-icon.png", 180, big, false}, // an iPhone rounds it itself
	} {
		var data bytes.Buffer
		if err := png.Encode(&data, raster(icon.drawing, colors, icon.px, icon.rounded)); err != nil {
			log.Fatalf("draw %s: %v", icon.path, err)
		}
		write(icon.path, data.Bytes())
	}

	write("web/icons/logo.svg", []byte(svg(medium, colors)))
	write("web/favicon.svg", []byte(svg(tiny, colors)))

	var images []image.Image
	for _, px := range []int{16, 32, 48} {
		images = append(images, raster(sized(px), colors, px, true))
	}
	ico, err := encodeICO(images)
	if err != nil {
		log.Fatalf("draw favicon.ico: %v", err)
	}
	write("web/favicon.ico", ico)
}

func write(path string, data []byte) {
	if err := os.WriteFile(path, data, 0644); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("wrote %s\n", path)
}

var colorVariable = regexp.MustCompile(`--(icon-bg|ripple|drop):\s*(#[0-9A-Fa-f]{6});`)

// stylesheetColors reads the logo's colors from the variables at the top of the stylesheet.
func stylesheetColors(path string) (palette, error) {
	css, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	colors := palette{}
	for _, m := range colorVariable.FindAllStringSubmatch(string(css), -1) {
		colors[m[1]] = m[2]
	}
	if len(colors) != 3 {
		return nil, fmt.Errorf("%s: expected --icon-bg, --ripple and --drop, found %d of them", path, len(colors))
	}
	return colors, nil
}

// encodeICO returns an ICO file of embedded PNG images, which browsers and Windows accept.
func encodeICO(images []image.Image) ([]byte, error) {
	type icoEntry struct {
		data []byte
		w, h int
	}

	entries := make([]icoEntry, len(images))
	for i, img := range images {
		b := img.Bounds()
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			return nil, fmt.Errorf("encode image %d: %w", i, err)
		}
		entries[i] = icoEntry{data: buf.Bytes(), w: b.Dx(), h: b.Dy()}
	}

	var out bytes.Buffer

	// ICONDIR header
	writeU16(&out, 0)                    // reserved
	writeU16(&out, 1)                    // type: 1 = ICO
	writeU16(&out, uint16(len(entries))) // image count

	// Offset to first image data: 6 (header) + N*16 (directory entries)
	offset := uint32(6 + len(entries)*16)
	for _, e := range entries {
		w := uint8(e.w)
		if e.w >= 256 {
			w = 0
		}
		h := uint8(e.h)
		if e.h >= 256 {
			h = 0
		}
		out.WriteByte(w)                    // width (0 = 256)
		out.WriteByte(h)                    // height (0 = 256)
		out.WriteByte(0)                    // color count (0 = no palette)
		out.WriteByte(0)                    // reserved
		writeU16(&out, 1)                   // color planes
		writeU16(&out, 32)                  // bits per pixel
		writeU32(&out, uint32(len(e.data))) // size of image data
		writeU32(&out, offset)              // offset of image data
		offset += uint32(len(e.data))
	}
	for _, e := range entries {
		out.Write(e.data)
	}

	return out.Bytes(), nil
}

func writeU16(b *bytes.Buffer, v uint16) {
	_ = binary.Write(b, binary.LittleEndian, v)
}

func writeU32(b *bytes.Buffer, v uint32) {
	_ = binary.Write(b, binary.LittleEndian, v)
}
