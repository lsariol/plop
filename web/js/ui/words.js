// How things are said on screen.

import { isPhone, platform } from '../engine/platform.js';

const SIZES = [
    [1e9, 'GB'],
    [1e6, 'MB'],
    [1e3, 'KB'],
];

/** A size such as "3.1 MB". */
export function size(bytes) {
    for (const [unit, name] of SIZES) {
        if (bytes >= unit) return `${(bytes / unit).toFixed(bytes >= unit * 10 ? 0 : 1).replace('.0', '')} ${name}`;
    }
    return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

/** Such as "2.1 MB/s". */
export const speed = (bytesPerSecond) => `${size(Math.round(bytesPerSecond))}/s`;

/** How long something still takes, no more exactly than it's known. */
export function timeLeft(seconds) {
    if (seconds < 60) return `${count(seconds < 10 ? Math.max(1, Math.ceil(seconds)) : Math.ceil(seconds / 5) * 5, 'second', 'seconds')} left`;
    return `${seconds < 2 * 3_600 ? count(Math.round(seconds / 60), 'minute', 'minutes') : duration(seconds)} left`;
}

export const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** A length of time such as "24 hours" or "7 days". */
export function duration(seconds) {
    if (seconds >= 2 * 86_400) return count(Math.round(seconds / 86_400), 'day', 'days');
    if (seconds >= 3_600) return count(Math.round(seconds / 3_600), 'hour', 'hours');
    return count(Math.round(seconds / 60), 'minute', 'minutes');
}

export const when = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** A time in a list: only the hour for today, and else the day too. */
export function moment(time) {
    const then = new Date(time);
    const hour = then.toLocaleTimeString([], { timeStyle: 'short' });
    return then.toDateString() === new Date().toDateString() ? hour : when(time);
}

/** How long ago something was, such as "5 minutes ago". */
export function ago(time) {
    const seconds = (Date.now() - new Date(time)) / 1000;
    return seconds < 60 ? 'just now' : `${duration(seconds)} ago`;
}

/** Whether a device can be reached now. One with notifications can, though Plop isn't open there. */
export const presence = (device) => (device.online ? 'Online' : device.push ? 'Reachable' : 'Offline');

/** What to call the device this runs on. */
export const thisDevice = () => (platform() === 'ipados' ? 'This iPad' : isPhone() ? 'This phone' : 'This computer');

export const names = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

const PROBLEMS = {
    unreachable: "Couldn't reach the server. Check your connection and try again.",
    unavailable: "The server isn't available right now. Try again in a moment.",
    internal: 'Something went wrong on the server. Try again in a moment.',
    rate_limited: 'That was too often. Wait a minute, then try again.',
    client_too_old: 'This version of Plop is too old. Close it and open it again.',
    signed_out: "You're signed out. Sign in again.",
    no_keys: "This browser can't keep this device's keys, which Plop needs. Private windows often can't. Try a normal window, or a newer browser.",
    storage_full: "This device's storage is full. Free some space, then try again.",
    other_tab: 'Plop was set up again in another tab.',
    start_over: 'This device has to be added to the account again, so it needs a new code.',
    wrong_state: 'That took too long or was stopped. Start again.',
    too_many_tries: 'These two devices were compared three times already. Turn this one away and let it sign in again.',
    not_found: "That device isn't there any more.",
    conflict: 'That changed in the meantime. Try again.',
};

/** What to tell the person about an error. A screen's own words come first. */
export function problem(err, own = {}) {
    const said = typeof err.code === 'string' ? err.message : null; // the browser's own errors have numbers
    return own[err.code] ?? PROBLEMS[err.code] ?? said ?? 'Something went wrong. Try again.';
}
