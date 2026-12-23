// Small helpers for the page. Text always goes in as text, never as HTML.

export const $ = (id) => document.getElementById(id);

/** Makes an element. Properties starting with "on" are listeners; the rest are set as they are. */
export function el(tag, properties = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(properties)) {
        if (value === undefined || value === null) continue;
        if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
        else if (name in element) element[name] = value;
        else element.setAttribute(name, value);
    }
    element.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return element;
}

const SVG = 'http://www.w3.org/2000/svg';

export function icon(name) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG, 'use');
    use.setAttribute('href', `#icon-${name}`);
    svg.append(use);
    return svg;
}

export const show = (element, visible) => { element.hidden = !visible; };

/** Writes text only when it changed, so a screen reader doesn't say it again. */
export function setText(element, text) {
    if (element.textContent !== text) element.textContent = text;
}

/** Says something to a screen reader only. */
export const announce = (text) => setText($('status'), text);

/** Shows a problem below a form, or clears it. */
export function setError(element, text) {
    setText(element, text ?? '');
    show(element, Boolean(text));
}

/** Moves the focus on when what had it is gone, so the keyboard and a screen reader don't start over. */
export function refocus(element) {
    const active = document.activeElement;
    if (active === document.body || active.getClientRects().length === 0) element?.focus();
}

/** Runs something started by a button, which can't be pressed again until it's done. */
export async function busy(button, act) {
    if (button.disabled) return;
    const hadFocus = document.activeElement === button;
    button.disabled = true;
    try {
        await act();
    } finally {
        button.disabled = false;
        if (hadFocus && document.activeElement === document.body) button.focus();
    }
}

/** Replaces a list's items, keeping the elements of those that stay, and with them the focus. */
export function updateList(list, items, keyOf, make, update) {
    const existing = new Map([...list.children].map((child) => [child.dataset.key, child]));
    items.forEach((item, i) => {
        const key = keyOf(item);
        let child = existing.get(key);
        existing.delete(key);
        if (!child) {
            child = make(item);
            child.dataset.key = key;
        }
        update(child, item);
        if (list.children[i] !== child) list.insertBefore(child, list.children[i] ?? null);
    });
    existing.forEach((child) => child.remove());
}

/** Opens a dialog, and tells when it was closed in any way. */
export function openDialog(dialog, onClose) {
    if (dialog.open) return;
    dialog.addEventListener('close', () => onClose?.(dialog.returnValue), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
}

/** Asks for a yes or no. */
export function ask(title, text, yes, isDanger = false) {
    setText($('askTitle'), title);
    setText($('askText'), text);
    setText($('askYes'), yes);
    $('askYes').className = isDanger ? 'button danger' : 'button';
    return new Promise((resolve) => { openDialog($('askDialog'), (answer) => resolve(answer === 'yes')); });
}
