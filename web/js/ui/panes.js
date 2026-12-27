// The three panes, Inbox, Send and Activity: side by side where there's room, else one at a time.

import { $, show } from './dom.js';

const NAMES = ['inbox', 'send', 'activity'];
const START = 'send';
const WIDE = matchMedia('(min-width: 1100px)');
const CALM = matchMedia('(prefers-reduced-motion: reduce)');
/** For browsers that don't say when scrolling has ended. */
const SETTLED = 120;

/** `onShow` is called when another pane is in front. */
export function createPanes({ onShow }) {
    const container = $('panes');
    const paneOf = (name) => $(`${name}View`);
    const tabOf = (name) => $(`${name}Tab`);
    let current = START;
    let settling;
    let alone = false; // only the Inbox is there, without an account
    let isMoving = false; // to the current pane, on its own

    function move(behavior) {
        isMoving ||= behavior === 'smooth';
        container.scrollTo({ left: paneOf(current).offsetLeft - container.offsetLeft, behavior });
    }

    /** Only what's in front can have the focus, or be read out. */
    function mark() {
        for (const name of NAMES) {
            const isCurrent = name === current;
            paneOf(name).inert = !WIDE.matches && !isCurrent;
            paneOf(name).setAttribute('role', WIDE.matches || alone ? 'region' : 'tabpanel');
            show(paneOf(name), !alone || isCurrent);
            tabOf(name).setAttribute('aria-selected', isCurrent);
            tabOf(name).tabIndex = isCurrent ? 0 : -1;
        }
    }

    function choose(name) {
        if (name === current) return;
        current = name;
        mark();
        onShow();
    }

    /** Takes over the pane a swipe ended at. A move that got stuck on its way is finished. */
    function settle() {
        clearTimeout(settling);
        if (WIDE.matches || container.clientWidth === 0) return;
        const reached = NAMES[Math.round(container.scrollLeft / container.clientWidth)] ?? current;
        if (isMoving && reached !== current) return move('instant');
        isMoving = false;
        choose(reached);
    }

    function go(name) {
        choose(name);
        if (WIDE.matches) paneOf(name).querySelector('h1').focus();
        else move(CALM.matches ? 'instant' : 'smooth');
    }

    container.addEventListener(
        'scroll',
        () => {
            clearTimeout(settling);
            settling = setTimeout(settle, SETTLED);
        },
        { passive: true },
    );
    container.addEventListener('scrollend', settle);
    container.addEventListener('pointerdown', () => {
        isMoving = false;
    });
    // Turning the phone, or making the window narrower, keeps the pane that was in front.
    new ResizeObserver(() => {
        mark();
        move('instant');
    }).observe(container);
    WIDE.addEventListener('change', () => {
        mark();
        onShow();
    });

    for (const name of NAMES) tabOf(name).addEventListener('click', () => go(name));
    $('tabs').addEventListener('keydown', (event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        const next = NAMES[NAMES.indexOf(current) + step];
        if (!next) return;
        event.preventDefault();
        go(next);
        tabOf(next).focus();
    });
    mark();

    return {
        go,
        get current() {
            return current;
        },
        /** Shows the panes or not, or only the Inbox. */
        show(isShown, isAlone = false) {
            show(container, isShown);
            show($('tabs'), isShown && !isAlone);
            if (alone === isAlone) return;
            alone = isAlone;
            current = alone ? 'inbox' : START;
            mark();
            move('instant');
        },
        get shown() {
            return !container.hidden;
        },
        isInFront: (name) => container.clientWidth > 0 && (WIDE.matches || name === current),
        /** Marks a tab with how many things wait behind it. */
        setCount(name, count) {
            const badge = tabOf(name).querySelector('.count');
            show(badge, count > 0);
            badge.firstChild.textContent = count > 99 ? '99+' : String(count);
        },
    };
}
