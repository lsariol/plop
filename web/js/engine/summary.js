// What to call something received, in a few words.

const PICTURE_TYPES = /^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp)$/;
const PICTURE_NAMES = /\.(jpe?g|png|gif|webp|avif|hei[cf]|bmp)$/i;
const VIDEO_NAMES = /\.(mp4|m4v|mov|webm|mkv)$/i;

/** Whether a file is a photo a browser may show. SVG isn't: it's a document that can hold scripts. */
export const isPicture = ({ name, type }) => (type ? PICTURE_TYPES.test(type) : PICTURE_NAMES.test(name));
export const isVideo = ({ name, type }) => (type ? /^video\/[\w.+-]+$/.test(type) : VIDEO_NAMES.test(name));

const TYPES = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    bmp: 'image/bmp',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
};
const HARMLESS = /^(audio\/[\w.+-]+|application\/pdf|text\/plain)$/;

/** The type to hand a received file to the browser with. What it could run or show as a page is only data to it. */
export function safeType(file) {
    if (isPicture(file) || isVideo(file)) return file.type || TYPES[file.name.split('.').at(-1).toLowerCase()] || 'application/octet-stream';
    return HARMLESS.test(file.type) ? file.type : 'application/octet-stream';
}

const several = (n, one, many) => (n === 1 ? one : `${n} ${many}`);

/** Such as "Photo", "3 files" or "Message". */
export function summary({ files }) {
    if (files.length === 0) return 'Message';
    if (files.every(isPicture)) return several(files.length, 'Photo', 'photos');
    if (files.every(isVideo)) return several(files.length, 'Video', 'videos');
    return several(files.length, 'File', 'files');
}

/** What to call something in a list: its first file, or the start of its message. */
export function titleOf({ text, files }) {
    if (files.length === 0) return text.trim().slice(0, 80);
    return files.length === 1 ? files[0].name : `${files[0].name} and ${files.length - 1} more`;
}
