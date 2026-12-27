// The page with all tags: making, renaming, coloring, pinning, merging and deleting them.

import { COLORS } from '../engine/tag-list.js';
import { $, ask, busy, el, icon, openDialog, refocus, setError, setText, show, updateList } from './dom.js';
import { dot } from './tagfield.js';
import { count, names, problem } from './words.js';

const NO_COLOR = 'none';

export function createTags({ account, inbox, tags }) {
    let editing = null; // the ID of the tag in the dialog, or null for a new one

    /** How many things in the Inbox have each tag. */
    function counts() {
        const found = new Map();
        for (const { id } of inbox.saved.flatMap((item) => tags.of(item))) found.set(id, (found.get(id) ?? 0) + 1);
        return found;
    }

    /** Such as "2 things here and whatever has it on your other devices". */
    const everything = (id) => {
        const here = counts().get(id) ?? 0;
        return here > 0 ? `${count(here, 'thing', 'things')} here, and whatever has it on your other devices` : 'whatever has it on your devices';
    };

    // ─── One tag ──────────────────────────────────────────────────────────

    const colorName = (color) => (color === NO_COLOR ? 'None' : color[0].toUpperCase() + color.slice(1));
    const showColor = () => setText($('tagColorName'), colorName($('tagForm').elements.color.value));

    $('tagColors').replaceChildren(
        ...[NO_COLOR, ...COLORS].map((color) =>
            el(
                'label',
                { className: 'swatch' },
                el('input', { type: 'radio', name: 'color', value: color, 'aria-label': colorName(color) }),
                dot(color === NO_COLOR ? null : color),
            ),
        ),
    );
    $('tagColors').addEventListener('change', showColor);

    function open(tag) {
        editing = tag?.id ?? null;
        setText($('tagTitle'), tag ? 'Edit tag' : 'New tag');
        $('tagName').value = tag?.name ?? '';
        $('tagForm').elements.color.value = tag?.color ?? NO_COLOR;
        $('tagPinned').checked = tag?.pinned ?? false;
        showColor();
        show($('tagMore'), Boolean(tag));
        show($('tagNameHint'), Boolean(tag));
        show($('tagMerge'), tags.list.length > 1);
        setError($('tagError'), null);
        openDialog($('tagDialog'));
        if (!tag) $('tagName').focus();
        else $('tagTitle').focus();
    }

    const rowOf = (id) => [...$('allTags').children].find((row) => row.dataset.key === id)?.querySelector('button');

    function close(id) {
        $('tagDialog').close();
        render();
        refocus(rowOf(id) ?? $('tagsTitle'));
    }

    async function save() {
        const { value: color } = $('tagForm').elements.color;
        const chosen = { name: $('tagName').value, color: color === NO_COLOR ? null : color, pinned: $('tagPinned').checked };
        const id = editing;
        try {
            if (id) await tags.change(id, chosen);
            const made = id ?? (await tags.make(chosen.name, chosen));
            close(made);
        } catch (err) {
            if (err.code !== 'taken' || !id) return setError($('tagError'), problem(err));
            // Two tags with one name are one tag.
            if (await askToMerge(id, err.tag.id, `There's already a tag called “${err.tag.name}”. `)) close(err.tag.id);
        }
    }

    $('tagForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        await busy($('tagSave'), save);
    });
    $('tagCancel').addEventListener('click', () => $('tagDialog').close());

    // ─── Merging and deleting ─────────────────────────────────────────────

    /** Asks before two tags become one, and says what that does. Returns whether they did. */
    async function askToMerge(id, into, why = '') {
        const [tag, other] = [tags.current(id), tags.current(into)];
        if (!tag || !other) return false;
        const isSure = await ask(
            `Merge “${tag.name}” into “${other.name}”?`,
            `${why}“${tag.name}” is gone then. What has it gets “${other.name}” instead: ${everything(id)}. This can't be undone.`,
            'Merge',
            true,
        );
        if (isSure) await tags.merge(id, into);
        return isSure;
    }

    $('tagMerge').addEventListener('click', () => {
        const tag = tags.current(editing);
        if (!tag) return;
        setText($('mergeTitle'), `Merge “${tag.name}”`);
        $('mergeInto').replaceChildren(...tags.list.filter(({ id }) => id !== tag.id).map(({ id, name }) => el('option', { value: id }, name)));
        openDialog($('mergeDialog'), async (answer) => {
            const into = $('mergeInto').value;
            if (answer === 'yes')
                await attempt(async () => {
                    if (await askToMerge(editing, into)) close(into);
                });
        });
    });

    $('tagDelete').addEventListener('click', () =>
        attempt(async () => {
            const tag = tags.current(editing);
            if (
                !tag ||
                !(await ask(
                    `Delete “${tag.name}”?`,
                    `It's taken off ${everything(tag.id)}. The things themselves stay. This can't be undone.`,
                    'Delete tag',
                    true,
                ))
            )
                return;
            await tags.delete(tag.id);
            close(null);
        }),
    );

    async function attempt(act) {
        try {
            await act();
        } catch (err) {
            setError($('tagError'), problem(err));
        }
    }

    // ─── The list ─────────────────────────────────────────────────────────

    $('newTag').addEventListener('click', () => open(null));

    function render() {
        if (account.phase !== 'ready') return;
        const { list } = tags;
        setText(
            $('tagsSummary'),
            list.length === 0
                ? 'You have no tags yet. Type one when you send something, or make one here.'
                : `${count(list.length, 'tag', 'tags')}, the same on all your devices${list.length > 3 ? '' : `: ${names(list.map(({ name }) => name))}`}.`,
        );
        if ($('tagsView').hidden) return;
        const here = counts();
        show($('noTags'), list.length === 0);
        updateList(
            $('allTags'),
            list,
            ({ id }) => id,
            ({ id }) =>
                el(
                    'li',
                    {},
                    el(
                        'button',
                        { type: 'button', className: 'row tag-row', onclick: () => open(tags.current(id)) },
                        dot(null),
                        el('span', { className: 'row-main' }, el('bdi', { className: 'row-title' }), el('span', { className: 'row-text' })),
                        icon('next'),
                    ),
                ),
            ({ firstChild: button }, { id, name, color, pinned }) => {
                const n = here.get(id) ?? 0;
                button.firstChild.className = `dot ${color ?? 'none'}`;
                setText(button.querySelector('.row-title'), name);
                setText(
                    button.querySelector('.row-text'),
                    [pinned ? 'Pinned' : '', n > 0 ? `on ${count(n, 'thing', 'things')} here` : ''].filter(Boolean).join(', '),
                );
            },
        );
    }

    /** What the server refused, for the notices: a name another tag has by now, or one tag too many. */
    function refusals() {
        return tags.refused.map((refusal) => {
            const dismiss = () => tags.dismiss(refusal);
            const [tag, other] = [refusal.id, refusal.other].map((id) => id && tags.current(id));
            if (refusal.why === 'unmerged') {
                return {
                    key: refusal.key,
                    title: `“${tag?.name ?? refusal.name}” wasn't merged`,
                    text: 'The other tag was deleted on another device first, so everything keeps the one it has.',
                    actions: [['OK', dismiss]],
                };
            }
            if (refusal.why === 'full' || !tag || !other) {
                return {
                    key: refusal.key,
                    title: `“${refusal.name}” wasn't kept as a tag`,
                    text:
                        refusal.why === 'full'
                            ? 'You have as many tags as an account can have. What has it keeps its name, and it becomes a tag once you delete or merge others.'
                            : 'That name was taken meanwhile.',
                    actions: [['OK', dismiss]],
                };
            }
            return {
                key: refusal.key,
                title: `“${tag.name}” wasn't renamed`,
                text: `Another device made a tag called “${other.name}” first. You can merge the two.`,
                actions: [
                    [
                        'Merge',
                        async () => {
                            if (await askToMerge(tag.id, other.id)) await dismiss();
                        },
                    ],
                    ['Keep both', dismiss],
                ],
            };
        });
    }

    return { render, refusals };
}
