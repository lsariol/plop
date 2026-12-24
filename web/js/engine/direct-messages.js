// What two devices say to each other on a direct connection: one byte for the kind, then big-endian numbers.

const PART = 1;
const HAVE = 2;
const GOT = 3;
const END = 4;

/** The longest message either side may send. */
export const LONGEST_MESSAGE = 64 * 1024;
/** What a part has in front of its bytes. */
export const PART_HEADER = 13;
const HAVE_HEADER = 5;
const RANGE = 8;

/** The other device broke a rule, so nothing it says counts any more. */
export class Violation extends Error {
    constructor(what) {
        super(`direct: the other device sent ${what}.`);
    }
}

const malformed = () => new Violation("a message that isn't one of the protocol's");

/** Reads a message. A part's bytes stay where they are and aren't copied. */
export function readMessage(data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > LONGEST_MESSAGE) throw malformed();
    const view = new DataView(data);
    const length = data.byteLength;
    const kind = view.getUint8(0);
    if (kind === PART && length > PART_HEADER) {
        return { kind: 'part', chunk: view.getUint32(1), offset: view.getUint32(5), total: view.getUint32(9), bytes: new Uint8Array(data, PART_HEADER) };
    }
    if (kind === HAVE && length >= HAVE_HEADER && length === HAVE_HEADER + view.getUint32(1) * RANGE) {
        const ranges = [];
        for (let at = HAVE_HEADER; at < length; at += RANGE) ranges.push([view.getUint32(at), view.getUint32(at + 4)]);
        return { kind: 'have', ranges };
    }
    if (kind === GOT && length === 5) return { kind: 'got', chunk: view.getUint32(1) };
    if (kind === END && length === 1) return { kind: 'end' };
    throw malformed();
}

/** Writes parts into the same memory again and again, since a channel copies what it's given. */
export class PartWriter {
    constructor(longest) {
        this.most = longest - PART_HEADER; // bytes of a chunk in one part
        this.message = new Uint8Array(longest);
        this.message[0] = PART;
        this.view = new DataView(this.message.buffer);
    }

    write(chunk, offset, total, bytes) {
        this.view.setUint32(1, chunk);
        this.view.setUint32(5, offset);
        this.view.setUint32(9, total);
        this.message.set(bytes, PART_HEADER);
        return this.message.subarray(0, PART_HEADER + bytes.length);
    }
}

/** Lists of [first, last], in as many messages as it takes. There's always one, since the sender waits for it. */
export function haveMessages(ranges, longest) {
    const most = Math.floor((longest - HAVE_HEADER) / RANGE);
    const messages = [];
    do {
        const some = ranges.slice(messages.length * most, (messages.length + 1) * most);
        const view = new DataView(new ArrayBuffer(HAVE_HEADER + some.length * RANGE));
        view.setUint8(0, HAVE);
        view.setUint32(1, some.length);
        some.forEach(([first, last], i) => {
            view.setUint32(HAVE_HEADER + i * RANGE, first);
            view.setUint32(HAVE_HEADER + i * RANGE + 4, last);
        });
        messages.push(new Uint8Array(view.buffer));
    } while (messages.length * most < ranges.length);
    return messages;
}

export function gotMessage(chunk) {
    const message = new Uint8Array(5);
    message[0] = GOT;
    new DataView(message.buffer).setUint32(1, chunk);
    return message;
}

export const endMessage = () => new Uint8Array([END]);
