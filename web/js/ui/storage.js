// The browser's small storage. A person can block it: then nothing is kept, and Plop goes on without.

function guarded(name) {
    return {
        get(key) {
            try {
                return window[name].getItem(key);
            } catch {
                return null;
            }
        },
        /** Returns whether it was kept. */
        set(key, value) {
            try {
                window[name].setItem(key, value);
                return true;
            } catch {
                return false;
            }
        },
        remove(key) {
            try {
                window[name].removeItem(key);
            } catch {
                /* then nothing was kept either */
            }
        },
    };
}

export const local = guarded('localStorage');
export const session = guarded('sessionStorage');
