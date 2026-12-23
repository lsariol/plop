// Reads a QR code from a screenshot, with the decoder of the package the app only takes the encoder from.
import { decodeQR } from 'qr/decode.js';
import { PNG } from 'pngjs';
export function decodePNG(buffer) {
    const { width, height, data } = PNG.sync.read(buffer);
    return decodeQR({ width, height, data });
}
