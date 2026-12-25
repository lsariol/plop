// A received thing in parts: its message and each of its files can be picked and deleted alone.

/** What's left of a deleted file's entry. Its place stays, since the others are found by theirs. */
const DELETED = { name: 'Deleted', size: 0, type: '', deleted: true };

const sizeOf = (files) => files.reduce((sum, { size }) => sum + size, 0);

/** A record as the app shows it: only the files that are still here, each with its number in the storage. */
export function asItem(record) {
    const files = record.files.map((file, number) => ({ ...file, number })).filter((file) => !file.deleted);
    return { ...record, files, size: sizeOf(files) };
}

/** Some of a thing, by `parts`: {text, files}, of which text is whether its message counts, and files are numbers. */
export function pick(item, parts) {
    const files = item.files.filter(({ number }) => parts.files.includes(number));
    return { ...item, text: parts.text ? item.text : '', files, size: sizeOf(files), parts };
}

/** Whether parts are everything a thing still has. */
export const isWhole = (item, { text, files }) => (text || !item.text) && item.files.every(({ number }) => files.includes(number));

/** Those of some parts that a record still has, or null if none are left. */
export function present(record, { text, files }) {
    const left = { text: text && Boolean(record.text), files: files.filter((number) => record.files[number] && !record.files[number].deleted) };
    return left.text || left.files.length > 0 ? left : null;
}

/** What tells a pick apart: the thing's ID, and its parts if it isn't all of it. */
export const keyOf = ({ id, parts }) => (parts ? [id, parts.text ? 'text' : '', ...parts.files].join(' ') : id);

/** Whether a thing, or a part of it, is being moved. */
export const isMoving = ({ move, partMove }) => [move, partMove].some((m) => m && !m.failed);

/** A record without some of its parts, or null if nothing is left of it. */
export function without(record, { text, files }) {
    const left = record.files.map((file, number) => (files.includes(number) ? DELETED : file));
    const next = { ...record, text: text ? '' : record.text, files: left, size: sizeOf(left), partMove: undefined };
    return next.text || left.some((file) => !file.deleted) ? next : null;
}
