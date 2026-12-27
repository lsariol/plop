// What kind of device this is.

export function platform() {
    const agent = navigator.userAgent;
    if (/iPhone|iPod/.test(agent)) return 'ios';
    // An iPad calls itself a Mac, but only one of them has a touchscreen.
    if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return 'ipados';
    if (/Android/.test(agent)) return 'android';
    if (/Windows/.test(agent)) return 'windows';
    if (/Macintosh/.test(agent)) return 'macos';
    if (/CrOS/.test(agent)) return 'chromeos';
    return /Linux/.test(agent) ? 'linux' : 'other';
}

export const isApple = () => ['ios', 'ipados'].includes(platform());

/** Whether the system stops this app when it's not on the screen. */
export const isPhone = () => isApple() || platform() === 'android';

const PLATFORM_NAMES = { ios: 'iPhone', ipados: 'iPad', android: 'Android phone', windows: 'Windows', macos: 'Mac', chromeos: 'ChromeOS', linux: 'Linux' };

/** What to call a platform, such as "Windows", or "" for one this app doesn't know. */
export const platformName = (name) => PLATFORM_NAMES[name] ?? '';

/** A name to suggest for this device, such as "iPhone" or "Firefox on Windows". */
export function suggestedName() {
    const here = platform();
    if (isPhone()) return PLATFORM_NAMES[here];
    const agent = navigator.userAgent;
    const [, browser] = [
        [/Edg\//, 'Edge'],
        [/OPR\//, 'Opera'],
        [/Firefox\//, 'Firefox'],
        [/Chrome\//, 'Chrome'],
        [/Safari\//, 'Safari'],
    ].find(([pattern]) => pattern.test(agent)) ?? [null, 'Browser'];
    return here === 'other' ? browser : `${browser} on ${PLATFORM_NAMES[here]}`;
}

/** Whether this is the app on the home screen, not a page in a browser. */
export const isInstalled = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
