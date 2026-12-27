// A short word about something that's done, in front of everything, also for a screen reader.

import { el, icon, setText, show } from './dom.js';

const SHOWN_FOR = 7_000;
/** A screen reader only says what changes in an element it already knows. */
const NOTICED_AFTER = 100;

const text = el('span', {});
const toast = el('p', { className: 'toast', role: 'status', hidden: true }, icon('check'), text);
let hiding; // timers
let saying;

/** Says it for a while. `isDone` shows a check mark with it. */
export function toastText(words, isDone = true) {
    // What's outside of an open dialog is behind it, and out of reach for a screen reader.
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
    (dialog ?? document.body).append(toast);
    dialog?.addEventListener(
        'close',
        () => {
            if (toast.parentElement === dialog) document.body.append(toast);
        },
        { once: true },
    );
    clearTimeout(hiding);
    clearTimeout(saying);
    setText(text, '');
    toast.firstElementChild.toggleAttribute('hidden', !isDone); // a picture has no such property
    toast.classList.add('empty');
    show(toast, true);
    saying = setTimeout(() => {
        setText(text, words);
        toast.classList.remove('empty');
    }, NOTICED_AFTER);
    hiding = setTimeout(() => show(toast, false), SHOWN_FOR);
}
