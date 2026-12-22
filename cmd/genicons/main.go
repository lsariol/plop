// genicons makes the web app's icons in every size it needs from the drawings in assets/icons. Run it from the project root.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/png"
	"log"
	"os"
)

// safe keeps the splash inside the circle that a phone may cut a maskable icon to.
const safe = 0.9

func main() {
	icon, small := load("plop-icon"), load("plop-icon-small")
	for _, size := range []struct {
		path   string
		px     int
		full   bool
		splash float64
	}{
		{"web/icons/icon-192.png", 192, false, 1},
		{"web/icons/icon-512.png", 512, false, 1},
		{"web/icons/maskable-512.png", 512, true, safe},
		{"web/icons/apple-touch-icon.png", 180, true, 1}, // an iPhone rounds it itself
	} {
		var data bytes.Buffer
		if err := png.Encode(&data, icon.raster(size.px, size.full, size.splash)); err != nil {
			log.Fatalf("draw %s: %v", size.path, err)
		}
		write(size.path, data.Bytes())
	}

	copyDrawing("plop-icon", "web/icons/logo.svg")
	copyDrawing("plop-icon-inverted", "web/icons/logo-inverted.svg")
	copyDrawing("plop-icon-small", "web/favicon.svg")

	ico, err := encodeICO([]image.Image{small.raster(16, false, 1), icon.raster(32, false, 1), icon.raster(48, false, 1)})
	if err != nil {
		log.Fatalf("draw favicon.ico: %v", err)
	}
	write("web/favicon.ico", ico)
}

func source(name string) string { return "assets/icons/" + name + ".svg" }

func load(name string) drawing {
	d, err := read(source(name))
	if err != nil {
		log.Fatal(err)
	}
	return d
}

func copyDrawing(name, path string) {
	data, err := os.ReadFile(source(name))
	if err != nil {
		log.Fatal(err)
	}
	write(path, data)
}

func write(path string, data []byte) {
	if err := os.WriteFile(path, data, 0644); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("wrote %s\n", path)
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
