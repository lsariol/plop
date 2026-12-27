// Choosing tags: a few ready to tap, suggestions while typing, and a new one by just typing it.

import { MAX_TAGS } from '../engine/content.js';
import { cleanName, nameKey } from '../engine/tag-list.js';
import { el, icon, setText, show, updateList } from './dom.js';

/** A tag's color as a dot. It never stands alone: the name is always beside it. */
export const dot = (color) => el('span', { className: `dot ${color ?? 'none'}`, 'aria-hidden': 'true' });

/** A tag to look at. */
export const label = ({ name, color }) => el('li', {}, dot(color), el('bdi', {}, name));

/** Connects a list of chips, an input and a list of suggestions. `onChange` is called when the person chose something else. */
export function createTagField({ tags, chips, input, suggestions, onChange }) {
    let chosen = []; // {id, name}, without an ID for one that may not exist yet
    let active = -1; // the suggestion the arrow keys are at

    /** Follows what became of the chosen tags meanwhile: renamed, merged, deleted, or made elsewhere under the same name. */
    function settle() {
        const now = new Map();
        for (const { id, name } of chosen) {
            const tag = id ? tags.current(id) : tags.find(name);
            if (tag === null && id) continue;
            now.set(nameKey(tag?.name ?? name), { id: tag?.id ?? id, name: tag?.name ?? name, color: tag?.color });
        }
        chosen = [...now.values()];
    }

    const isChosen = ({ name }) => chosen.some((tag) => nameKey(tag.name) === nameKey(name));

    function add(tag) {
        if (!isChosen(tag) && chosen.length < MAX_TAGS) chosen.push(tag);
    }

    function toggle(tag, chip) {
        input.value = ''; // it was typed to find a tag, and here is one
        if (isChosen(tag)) chosen = chosen.filter(({ name }) => nameKey(name) !== nameKey(tag.name));
        else add(tag);
        render();
        onChange();
        if (!chip.isConnected) input.focus();
    }

    /** Takes what's typed as tags. */
    function commit() {
        const typed = input.value.split(',').map(cleanName).filter(Boolean);
        input.value = '';
        typed.forEach((name) => add({ id: null, name }));
        render();
        if (typed.length > 0) onChange();
    }

    function pick(name) {
        input.value = name;
        commit();
    }

    function renderSuggestions() {
        const typed = cleanName(input.value);
        const found = typed && !input.value.includes(',') ? tags.suggest(typed).filter((tag) => !isChosen(tag)) : [];
        const isNew = typed && !input.value.includes(',') && !tags.find(typed) && !isChosen({ name: typed });
        const options = [...found.map((tag) => ({ key: `= ${tag.id}`, ...tag })), ...(isNew ? [{ key: '+', name: typed, isNew }] : [])];
        active = Math.min(active, options.length - 1);
        updateList(
            suggestions,
            options,
            ({ key }) => key,
            (option) =>
                el(
                    'li',
                    {
                        role: 'option',
                        id: `${suggestions.id}${option.key === '+' ? 'New' : option.id}`,
                        onclick: ({ currentTarget }) => pick(currentTarget.dataset.name),
                    },
                    option.isNew ? icon('add') : dot(option.color),
                    el('span', {}),
                ),
            (row, option) => {
                row.dataset.name = option.name;
                setText(row.lastChild, option.isNew ? `New tag “${option.name}”` : option.name);
            },
        );
        [...suggestions.children].forEach((row, i) => row.setAttribute('aria-selected', i === active));
        show(suggestions, options.length > 0);
        input.setAttribute('aria-expanded', options.length > 0);
        if (active < 0) input.removeAttribute('aria-activedescendant');
        else input.setAttribute('aria-activedescendant', suggestions.children[active].id);
    }

    function render() {
        settle();
        const { quick } = tags;
        const shown = [...quick, ...chosen.filter(({ name }) => !quick.some((tag) => nameKey(tag.name) === nameKey(name)))];
        updateList(
            chips,
            shown,
            ({ name }) => nameKey(name),
            () => el('li', {}, el('button', { type: 'button', className: 'tag' })),
            ({ firstChild: chip }, tag) => {
                const look = `${tag.name} ${tag.color ?? ''}`;
                if (chip.dataset.look !== look) {
                    chip.dataset.look = look;
                    chip.replaceChildren(dot(tag.color), el('bdi', {}, tag.name), icon('check'));
                    chip.onclick = () => toggle({ id: tag.id, name: tag.name }, chip);
                }
                chip.setAttribute('aria-pressed', isChosen(tag));
            },
        );
        renderSuggestions();
    }

    input.addEventListener('input', () => {
        active = -1;
        renderSuggestions();
    });
    input.addEventListener('keydown', (event) => {
        const { key } = event;
        const count = suggestions.children.length;
        if (event.isComposing) return;
        if ((key === 'ArrowDown' || key === 'ArrowUp') && count > 0) {
            event.preventDefault();
            active = key === 'ArrowDown' ? (active + 1) % count : (active <= 0 ? count : active) - 1;
            renderSuggestions();
        } else if (key === 'Enter' && active >= 0) {
            event.preventDefault();
            pick(suggestions.children[active].dataset.name);
        } else if (key === 'Enter' || key === ',') {
            event.preventDefault();
            commit();
        } else if (key === 'Escape' && !suggestions.hidden) {
            event.preventDefault();
            input.value = '';
            renderSuggestions();
        }
    });
    input.addEventListener('blur', commit);
    // The input is left only once the tap has arrived: closing the suggestions first would move the button away from under the finger.
    input.form.addEventListener('mousedown', (event) => {
        if (document.activeElement === input && event.target.closest('button, label, .suggestions')) event.preventDefault();
    });
    input.form.addEventListener('click', ({ target }) => {
        if (document.activeElement === input) target.closest('button')?.focus();
    });

    return {
        commit,
        render,
        get value() {
            return chosen.map(({ id, name }) => ({ id, name }));
        },
        set value(list) {
            chosen = list.map(({ id, name }) => ({ id, name }));
            input.value = '';
            active = -1;
            render();
        },
    };
}
