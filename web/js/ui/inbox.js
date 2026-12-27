// The Inbox: what other devices sent here, and what can be done with it.

import { find, isEmptyQuery, tagKey } from '../engine/finding.js';
import { findLinks } from '../engine/links.js';
import { isMoving, isWhole, pick } from '../engine/parts.js';
import { isPicture, isVideo, titleOf } from '../engine/summary.js';
import { nameKey } from '../engine/tag-list.js';
import { $, announce, ask, busy, closeByTapBeside, el, icon, openDialog, refocus, setError, setText, show, updateList } from './dom.js';
import { createHanding } from './handing.js';
import { createPictures } from './pictures.js';
import { createTagField, label } from './tagfield.js';
import { toastText } from './toast.js';
import { count, moment, names, problem, size, when } from './words.js';

/** What's shown at first, of everything and of one item. The rest comes on request. */
const ITEMS = 40;
const PICTURES = 9;
const FILES = 5;
/** Longer texts are cut short until they're opened. */
const LONG_TEXT = 700;
const LONG_LINES = 12;
/** How many things are named before some are deleted. */
const NAMED = 3;
/** An ending that says what a file is. Anything longer is part of its name. */
const ENDING = /\.([a-z0-9]{1,4})$/i;
const NO_QUERY = { words: '', tag: '', sender: '', kind: '' };

function whatWentWrong(err) {
    if (err.name === 'NotAllowedError') return "The browser didn't allow that. Try again.";
    return err instanceof DOMException || err.code ? problem(err) : err.message;
}

export function createInbox({ inbox, panes, account, tags, mover, moving }) {
    const pictures = createPictures({ inbox });
    const handing = createHanding({ onReady: () => render() });
    const fresh = new Set(); // what wasn't seen before the Inbox came to the front
    const selected = new Map(); // by ID, which parts of a thing are picked: {text, files}
    let selecting = false;
    let shownItems = ITEMS;
    let searching = false;
    let query = { ...NO_QUERY };
    let matching = []; // what the Inbox holds, as far as it fits the search

    // ─── One item ─────────────────────────────────────────────────────────

    /** A button that runs its own `act`, which changes with what the thing still has. */
    const button = ({ name, label: spoken, kind = 'quiet' }) =>
        el(
            'button',
            {
                type: 'button',
                className: `button small ${kind}`,
                'aria-label': spoken,
                onclick: ({ currentTarget }) => run(currentTarget, currentTarget.act),
            },
            name,
        );

    /** Shows what can be done as buttons: {name, act}, with a `key` where two have the same name. What would take fewer things at once can't be pressed. */
    function renderButtons(list, actions) {
        updateList(
            list,
            actions,
            ({ key, name }) => key ?? name,
            button,
            (element, { act, isTooMuch }) => {
                element.act = act;
                element.disabled = Boolean(element.isRunning || isTooMuch);
            },
        );
    }

    /** Runs what a button does, and says what came of it. A problem is told in the item, or in the open dialog. */
    async function run(from, act) {
        const place = from.closest('dialog, #selection, .item')?.querySelector('.error') ?? $('inboxError');
        await busy(from, async () => {
            from.isRunning = true;
            setError(place, null);
            try {
                const outcome = await act();
                if (outcome?.text) toastText(outcome.text, outcome.isDone);
            } catch (err) {
                setError(place, whatWentWrong(err));
            } finally {
                from.isRunning = false;
            }
        });
    }

    /** A text as it was written, with its web addresses as links. */
    const linked = (text) =>
        findLinks(text).map((part) =>
            part.link ? el('a', { href: part.link, target: '_blank', rel: 'noopener noreferrer', dir: 'ltr' }, part.text) : part.text,
        );

    /** The address, if a message is nothing else. */
    function onlyLink({ text }) {
        const [first, ...rest] = findLinks(text.trim());
        return rest.length === 0 ? first?.link : null;
    }

    const makeLink = (address) =>
        el(
            'a',
            { className: 'link-card', href: address, target: '_blank', rel: 'noopener noreferrer' },
            icon('link'),
            el(
                'span',
                { className: 'row-main' },
                el('strong', {}, new URL(address).host.replace(/^www\./, '')),
                el('span', { className: 'address', dir: 'ltr' }, address),
            ),
        );

    /** The message with what's in it to tap. A mark beside it picks it alone, if there's more to pick. */
    function makeText(item) {
        const address = onlyLink(item);
        return el(
            'div',
            { className: 'item-message', 'data-part': 'text' },
            el('div', { className: 'message-body' }, ...(address ? [makeLink(address)] : makeWords(item))),
            el('button', { type: 'button', className: 'pick-message', 'aria-label': 'Select the message', hidden: true }, mark()),
        );
    }

    function makeWords(item) {
        const isLong = item.text.length > LONG_TEXT || item.text.split('\n').length > LONG_LINES;
        const text = el('p', { className: 'item-text', dir: 'auto' });
        const showShort = () => {
            const start = item.text.split('\n').slice(0, LONG_LINES).join('\n').slice(0, LONG_TEXT);
            text.replaceChildren(...linked(`${start.toWellFormed?.() ?? start}…`));
        };
        if (!isLong) {
            text.replaceChildren(...linked(item.text));
            return [text];
        }
        showShort();
        let isOpen = false;
        const toggle = el(
            'button',
            {
                type: 'button',
                className: 'link',
                'aria-expanded': 'false',
                onclick: () => {
                    isOpen = !isOpen;
                    if (isOpen) text.replaceChildren(...linked(item.text));
                    else showShort();
                    setText(toggle, isOpen ? 'Show less' : 'Show all');
                    toggle.setAttribute('aria-expanded', isOpen);
                },
            },
            'Show all',
        );
        return [text, toggle];
    }

    /** Small pictures are made only once they come near what's in view. */
    const inView = new IntersectionObserver(
        (entries) => {
            for (const { target, isIntersecting } of entries) {
                if (!isIntersecting) continue;
                inView.unobserve(target);
                target.load();
            }
        },
        { root: $('inboxView'), rootMargin: '400px 0px' },
    );

    const mark = () => el('span', { className: 'mark', hidden: true }, icon('check'));

    /** What a picture's button is called: it opens the file, or picks it. */
    const nameOf = (file) => `${selecting ? 'Select' : isVideo(file) ? 'Open the video' : 'Open'} ${file.name}`;

    /** A photo, or a video with a play mark on one of its first frames. Without a picture there's its name. */
    function makePicture(item, file) {
        const ofVideo = isVideo(file);
        const tile = el(
            'button',
            { type: 'button', className: 'picture', 'data-part': String(file.number), 'aria-label': nameOf(file), onclick: () => openFile(item.id, file) },
            icon(ofVideo ? 'video' : 'picture'),
            mark(),
        );
        tile.load = async () => {
            const url = await pictures.small(item, file);
            if (!tile.isConnected) return;
            if (!url) tile.append(el('bdi', { className: 'picture-name' }, file.name));
            else
                tile.replaceChildren(
                    el('img', { src: url, alt: '', draggable: false }),
                    ofVideo ? el('span', { className: 'play' }, icon('play')) : '',
                    tile.querySelector('.mark'),
                );
        };
        inView.observe(tile);
        return el('li', {}, tile);
    }

    const makeFile = (item, file) => {
        const ending = file.name.match(ENDING)?.[1];
        return el(
            'li',
            {},
            el(
                'button',
                { type: 'button', className: 'file', 'data-part': String(file.number), onclick: () => openFile(item.id, file) },
                el('span', { className: 'ending', 'aria-hidden': 'true' }, ending?.toUpperCase() ?? icon('file')),
                el('bdi', { className: 'file-name' }, file.name),
                el('span', { className: 'size' }, size(file.size)),
                mark(),
            ),
        );
    };

    const isVisual = (file) => isPicture(file) || isVideo(file);

    /** Photos and videos side by side, the other files below each other, and only so many of each at first. */
    function makeFiles(item) {
        const groups = [
            ['pictures', 'Photos and videos', item.files.filter(isVisual), PICTURES, makePicture],
            ['files', 'Files', item.files.filter((file) => !isVisual(file)), FILES, makeFile],
        ];
        return groups
            .filter(([, , files]) => files.length > 0)
            .flatMap(([className, label, files, most, make]) => {
                const list = el('ul', { className, 'aria-label': label }, ...files.slice(0, most).map((file) => make(item, file)));
                const rest = files.slice(most);
                if (rest.length === 0) return [list];
                const more = el(
                    'button',
                    {
                        type: 'button',
                        className: 'link',
                        onclick: () => {
                            const added = rest.map((file) => make(item, file));
                            list.append(...added);
                            more.remove();
                            render();
                            added[0].querySelector('button').focus();
                        },
                    },
                    `Show ${rest.length} more`,
                );
                return [list, more];
            });
    }

    // ─── Picking things, and parts of them ────────────────────────────────

    const NONE = { text: false, files: [] };
    const partsOf = (item) => ({ text: Boolean(item.text), files: item.files.map(({ number }) => number) });
    const countParts = ({ text, files }) => files.length + (text ? 1 : 0);
    const isAllPicked = (item) => selected.has(item.id) && isWhole(item, selected.get(item.id));

    /** Picks a thing or lets go of it, or of one part of it: "text" or a file's number. */
    function toggle(item, part) {
        let next = { ...NONE, ...selected.get(item.id) };
        if (part === undefined || countParts(partsOf(item)) === 1) next = isAllPicked(item) ? NONE : partsOf(item);
        else if (part === 'text') next.text = !next.text;
        else next.files = next.files.includes(Number(part)) ? next.files.filter((n) => n !== Number(part)) : [...next.files, Number(part)];
        if (countParts(next) > 0) selected.set(item.id, next);
        else selected.delete(item.id);
        render();
    }

    const itemOf = (id) => inbox.saved.find((item) => item.id === id);

    /** While things are picked, a tap on one opens nothing. */
    function onTap(event, id) {
        if (!selecting || event.target.closest('.pick, .link')) return;
        event.preventDefault();
        event.stopPropagation();
        const item = itemOf(id);
        if (item) toggle(item, event.target.closest('[data-part]')?.dataset.part);
    }

    /** What's picked, of which whole things are just themselves. Only what the search shows can be, so nothing is deleted or moved unseen. */
    const picked = () =>
        matching
            .filter((item) => selected.has(item.id))
            .map((item) => (isAllPicked(item) ? item : pick(item, selected.get(item.id))))
            .filter((item) => item.text || item.files.length > 0);

    /** Such as "2 things, 1 message and 3 files". */
    function amount(picks) {
        const some = picks.filter(({ parts }) => parts);
        const files = some.reduce((sum, item) => sum + item.files.length, 0);
        const texts = some.filter(({ text }) => text).length;
        const whole = picks.length - some.length;
        return names(
            [whole > 0 && count(whole, 'thing', 'things'), texts > 0 && count(texts, 'message', 'messages'), files > 0 && count(files, 'file', 'files')].filter(
                Boolean,
            ),
        );
    }

    function renderPicks(row, item) {
        const parts = selecting && selected.get(item.id);
        const elements = [...row.querySelectorAll('[data-part]')];
        const now = JSON.stringify([selecting, parts, elements.length]);
        if (row.dataset.picks === now) return;
        row.dataset.picks = now;
        const total = countParts(partsOf(item));
        const isWholePicked = Boolean(parts) && isAllPicked(item);
        const box = row.querySelector('.pick input');
        show(row.querySelector('.pick'), selecting);
        box.checked = isWholePicked;
        box.indeterminate = Boolean(parts) && !isWholePicked;
        row.classList.toggle('picked', isWholePicked);
        const some = row.querySelector('.some');
        setText(some, box.indeterminate ? `${countParts(parts)} of ${total}` : '');
        show(some, box.indeterminate);
        const canPickParts = selecting && total > 1;
        const files = new Map(item.files.map((file) => [String(file.number), file]));
        for (const element of elements) {
            const { part } = element.dataset;
            const isPicked = Boolean(parts) && (part === 'text' ? parts.text : parts.files.includes(Number(part)));
            element.classList.toggle('picked-part', canPickParts && isPicked);
            show(element.querySelector('.mark'), canPickParts);
            const target = element.querySelector('.pick-message') ?? element;
            if (target !== element) show(target, canPickParts);
            if (canPickParts) target.setAttribute('aria-pressed', isPicked);
            else target.removeAttribute('aria-pressed');
            if (element.matches('.picture')) target.setAttribute('aria-label', nameOf(files.get(part)));
        }
    }

    // ─── Deleting ─────────────────────────────────────────────────────────

    /** Such as "This message and its 2 files are". */
    function whatItIs({ text, files }) {
        if (!text) return files.length === 1 ? 'This file is' : `These ${files.length} files are`;
        return files.length === 0 ? 'This message is' : `This message and its ${files.length === 1 ? 'file' : `${files.length} files`} are`;
    }

    /** Deletes picks: whole things, or parts of which the rest stays. */
    async function remove(picks, next) {
        const partial = picks.filter(({ parts }) => parts);
        if (partial.some(({ id }) => isMoving(itemOf(id)))) throw new Error('Some of this is being moved to a PC. Wait until that is done, or stop it first.');
        const called = picks.slice(0, NAMED).map((item) => `“${titleOf(item)}”`);
        if (picks.length > NAMED) called.push(`${picks.length - NAMED} more`);
        const [title, what] =
            picks.length > 1
                ? [`Delete ${amount(picks)}?`, `${names(called)} are`]
                : [`Delete ${partial.length > 0 && countParts(partial[0].parts) > 1 ? amount(picks) : called[0]}?`, whatItIs(picks[0])];
        const rest = partial.length > 0 ? ' The rest of what came with it stays here.' : '';
        const stays = 'What was saved outside of Plop stays, and so does what is on your other devices.';
        if (!(await ask(title, `${what} deleted from this device for good.${rest} ${stays}`, 'Delete', true))) return;
        await inbox.delete(picks.filter(({ parts }) => !parts).map(({ id }) => id));
        for (const some of partial) {
            if (!(await inbox.deleteParts(some)) && itemOf(some.id)) throw new Error('Some of this is being moved to a PC, so it was kept.');
        }
        announce('Deleted');
        render();
        next();
    }

    function make(item) {
        const { id } = item;
        const about = titleOf(item);
        const others = () => {
            const place = visible().findIndex((i) => i.id === id);
            return () => refocus($('inboxList').children[Math.min(place, visible().length - 1)]?.querySelector('.buttons button') ?? $('inboxTitle'));
        };
        const row = el(
            'li',
            { className: 'card item' },
            el(
                'div',
                { className: 'item-head' },
                el(
                    'label',
                    { className: 'pick', hidden: true },
                    el('input', { type: 'checkbox', onchange: () => toggle(itemOf(id)) }),
                    el('span', { className: 'unseen' }, `Select ${about}`),
                ),
                el('p', { className: 'item-from' }, el('bdi', {}, item.senderName)),
                el('span', { className: 'some', hidden: true }),
                el('span', { className: 'new', hidden: true }, 'New'),
                el('time', { className: 'size', dateTime: new Date(item.at).toISOString(), title: when(item.at) }, moment(item.at)),
            ),
            item.text && makeText(item),
            ...makeFiles(item),
            el('ul', { className: 'item-tags', 'aria-label': 'Tags' }),
            el('p', { className: 'hint gone', hidden: true }, 'The browser removed files of this, so only what you see here is left.'),
            el('p', { className: 'hint moves', hidden: true }),
            el('p', { className: 'hint too-much', hidden: true }, 'This is too much to save at once. With Select you can save it in parts.'),
            el('p', { className: 'error', role: 'alert', hidden: true }),
            el('div', { className: 'buttons' }),
        );
        row.dataset.id = id;
        row.addEventListener('click', (event) => onTap(event, id), { capture: true });
        const spoken = { Tags: `Tags of ${about}`, 'Copy text': `Copy the text of ${about}` };
        row.actionsOf = (now) =>
            [
                ...handing.ways([now]),
                ...(account.phase === 'ready' ? [{ name: 'Tags', act: () => editTags(id) }] : []),
                { name: 'Delete', act: () => remove([now], others()), kind: 'danger' },
            ].map((action) => ({ ...action, label: spoken[action.name] ?? action.label ?? `${action.name} ${about}` }));
        return row;
    }

    function update(row, item) {
        renderPicks(row, item);
        show(row.querySelector('.new'), (!item.seen || fresh.has(item.id)) && row.querySelector('.some').hidden); // there's room for one of them
        updateList(
            row.querySelector('.item-tags'),
            tags.of(item),
            ({ id, name, color }) => `${id} ${name} ${color}`,
            label,
            () => {},
        );
        const moves = moving.about(item);
        setText(row.querySelector('.moves'), moves);
        show(row.querySelector('.moves'), Boolean(moves));
        const actions = row.actionsOf(item);
        renderButtons(row.lastElementChild, actions);
        show(row.lastElementChild, !selecting);
        show(row.querySelector('.too-much'), !selecting && actions.some(({ isTooMuch }) => isTooMuch));
        show(row.querySelector('.gone'), handing.countGone(item) > 0);
    }

    // ─── Its tags ─────────────────────────────────────────────────────────

    const tagField = createTagField({ tags, chips: $('itemTagList'), input: $('itemTag'), suggestions: $('itemTagSuggestions'), onChange: () => {} });
    let tagging = null; // the IDs of the things whose tags are open, and the tags they had

    function openTags({ ids, had, title, note = '' }) {
        tagging = { ids, had };
        tagField.value = had;
        setText($('itemTagsTitle'), title);
        setText($('itemTagsNote'), note);
        show($('itemTagsNote'), Boolean(note));
        setError($('itemTagsError'), null);
        openDialog($('itemTagsDialog'));
        $('itemTagsTitle').focus();
    }

    const editTags = (id) => openTags({ ids: [id], had: tags.of(itemOf(id)), title: 'Tags' });

    /** Gives several things more tags. Those they have stay. */
    const addTags = (picks) =>
        openTags({
            ids: picks.map(({ id }) => id),
            had: [],
            title: `Add tags to ${count(picks.length, 'thing', 'things')}`,
            note: picks.some(({ parts }) => parts) ? 'A tag is for everything that came together, not for a single file of it.' : '',
        });

    $('itemTagsForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        await busy($('itemTagsSave'), async () => {
            tagField.commit();
            const { ids, had } = tagging;
            const chosen = tagField.value;
            const isIn = (list, tag) => list.some((other) => (tag.id && other.id ? tag.id === other.id : nameKey(tag.name) === nameKey(other.name)));
            const change = { add: chosen.filter((tag) => !isIn(had, tag)).map(({ name }) => name), remove: had.filter((tag) => !isIn(chosen, tag)) };
            try {
                for (const id of ids) if (itemOf(id)) await tags.put(itemOf(id), change);
                $('itemTagsDialog').close();
                if (selecting && change.add.length > 0) toastText(`Tagged ${count(ids.length, 'thing', 'things')}.`);
            } catch (err) {
                setError($('itemTagsError'), problem(err));
            }
        });
    });
    $('itemTagsCancel').addEventListener('click', () => $('itemTagsDialog').close());

    // ─── One file ─────────────────────────────────────────────────────────

    let opened = null; // its address, for the preview

    function openFile(id, file) {
        const item = itemOf(id);
        const whole = item && handing.fileOf(item, file.number);
        if (!whole) return;
        const preview = $('filePreview');
        const failed = () => {
            preview.replaceChildren();
            show(preview, false);
            setText($('fileText'), `${size(file.size)}. This browser can't show it, but another app may.`);
        };
        const isShown = isVisual(file);
        setText($('fileTitle'), file.name);
        setText($('fileText'), size(file.size));
        setError($('fileError'), null);
        show(preview, isShown);
        opened = isShown ? URL.createObjectURL(whole) : null;
        if (isPicture(file)) preview.replaceChildren(el('img', { src: opened, alt: file.name, onerror: failed }));
        else if (isVideo(file)) preview.replaceChildren(el('video', { src: opened, controls: true, playsInline: true, preload: 'metadata', onerror: failed }));
        renderButtons($('fileWays'), handing.ways([pick(item, { text: false, files: [file.number] })]));
        openDialog($('fileDialog'), () => {
            preview.replaceChildren();
            if (opened) URL.revokeObjectURL(opened);
            opened = null;
        });
        $('fileTitle').focus();
    }

    closeByTapBeside($('fileDialog'), 'img, video, h2, p, .buttons');
    $('fileClose').addEventListener('click', () => $('fileDialog').close());

    // ─── Several items ────────────────────────────────────────────────────

    function select(on, isNews = true) {
        selecting = on;
        selected.clear();
        if (isNews) render();
    }

    const isAll = () => matching.every(isAllPicked);

    $('inboxSelect').addEventListener('click', () => select(!selecting));
    /** What of the picks isn't being moved already. */
    const movable = () => picked().filter(moving.canMove);
    const canMove = () => account.phase === 'ready' && mover.places.length > 0;
    $('selectionAll').addEventListener('click', () => {
        const wasAll = isAll();
        selected.clear();
        if (!wasAll) matching.forEach((item) => selected.set(item.id, partsOf(item)));
        render();
    });
    $('selectionTags').addEventListener('click', () => addTags(picked()));
    $('selectionMove').addEventListener('click', () =>
        run($('selectionMove'), async () => {
            if ((await moving.move(movable(), amount(movable()))) !== 'yes') return;
            select(false);
            $('inboxTitle').focus();
        }),
    );
    $('selectionDelete').addEventListener('click', () =>
        run($('selectionDelete'), () =>
            remove(picked(), () => {
                select(false);
                $('inboxTitle').focus();
            }),
        ),
    );

    $('keptErase').addEventListener('click', () => run($('keptErase'), () => deleteAll(inbox)));

    function renderSelection() {
        const { saved } = inbox;
        const canPick = canMove() ? saved.length > 0 : saved.length > 1 || saved.some((item) => countParts(partsOf(item)) > 1);
        show($('inboxSelect'), selecting || canPick);
        setText($('inboxSelect'), selecting ? 'Done' : 'Select');
        show($('selection'), selecting);
        if (!selecting) return;
        const picks = picked();
        const ways = picks.length > 0 ? handing.ways(picks) : [];
        setText($('selectionText'), picks.length === 0 ? 'Tap things, or single photos and files in them.' : `${amount(picks)} selected`);
        setText($('selectionAll'), isAll() ? 'Select none' : 'Select all');
        renderButtons($('selectionWays'), ways);
        const gone = picks.reduce((sum, item) => sum + handing.countGone(item), 0);
        const isAllGone = gone === picks.reduce((sum, { files }) => sum + files.length, 0);
        setText(
            $('selectionGone'),
            `The browser removed ${count(gone, 'file', 'files')} of these, so ${isAllGone ? 'nothing' : 'only the rest'} can be saved.`,
        );
        show($('selectionGone'), gone > 0);
        show(
            $('selectionTooMuch'),
            ways.some(({ isTooMuch }) => isTooMuch),
        );
        show($('selectionMove'), canMove());
        $('selectionMove').disabled = movable().length === 0;
        show($('selectionTags'), account.phase === 'ready');
        $('selectionTags').disabled = picks.length === 0;
        $('selectionDelete').disabled = picks.length === 0;
    }

    // ─── Finding things ───────────────────────────────────────────────────

    const senderOf = ({ sender, senderName }) => account.device(sender)?.name ?? senderName;

    function search(changes) {
        query = { ...query, ...changes };
        shownItems = ITEMS;
        render();
    }

    function openSearch(isOpen) {
        searching = isOpen;
        $('searchWords').value = '';
        search(NO_QUERY);
        if (isOpen) $('searchWords').focus();
    }

    function clearSearch() {
        $('searchWords').value = '';
        search(NO_QUERY);
        $('inboxTitle').focus();
        $('inboxView').scrollTo(0, 0);
    }

    $('inboxSearch').addEventListener('click', () => openSearch(!searching));
    $('searchWords').addEventListener('input', () => search({ words: $('searchWords').value }));
    $('searchWords').addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        openSearch(false);
        $('inboxSearch').focus();
    });
    $('searchForm').addEventListener('submit', (event) => {
        event.preventDefault();
        $('searchWords').blur(); // which puts a phone's keyboard away
    });
    for (const [id, field] of [
        ['searchTag', 'tag'],
        ['searchSender', 'sender'],
        ['searchKind', 'kind'],
    ]) {
        $(id).addEventListener('change', () => search({ [field]: $(id).value }));
    }
    ['searchClear', 'nothingClear'].forEach((id) => $(id).addEventListener('click', clearSearch));

    /** Fills a filter with what's there to choose. Its first entry stands for everything. */
    function renderFilter(select, options, value) {
        if (document.activeElement !== select || select.value !== value) {
            const all = { key: '', name: select.options[0].text };
            updateList(
                select,
                [all, ...options],
                ({ key }) => key,
                ({ key }) => el('option', { value: key }),
                (option, { name }) => setText(option, name),
            );
            select.value = value;
        }
        show(select.parentElement, options.length > (value ? 0 : 1));
        select.classList.toggle('chosen', value !== '');
    }

    const byName = (a, b) => a.name.localeCompare(b.name);

    /** Works out what the Inbox shows. */
    function look() {
        const { saved } = inbox;
        if (saved.length === 0 && searching) {
            searching = false;
            query = { ...NO_QUERY };
        }
        show($('inboxSearch'), searching || saved.length > 1);
        $('inboxSearch').setAttribute('aria-expanded', searching);
        $('inboxSearch').setAttribute('aria-label', searching ? 'Close search' : 'Search');
        $('inboxSearch').firstElementChild.firstElementChild.setAttribute('href', `#icon-${searching ? 'close' : 'search'}`);
        show($('searchForm'), searching);
        if (!searching) {
            show($('inboxNothing'), false);
            matching = saved;
            return;
        }
        // The chosen tag may have been merged or deleted meanwhile, and what came from a device may be gone.
        const chosen = query.tag && tags.current(query.tag);
        if (chosen !== undefined) query.tag = chosen?.id ?? '';
        const used = new Map(saved.flatMap((item) => tags.of(item)).map((tag) => [tagKey(tag), tag.name]));
        if (chosen) used.set(chosen.id, chosen.name);
        const senders = new Map(saved.map((item) => [item.sender, senderOf(item)]));
        if (!senders.has(query.sender)) query.sender = '';
        const listed = (map) => [...map].map(([key, name]) => ({ key, name })).sort(byName);
        renderFilter($('searchTag'), listed(used), query.tag);
        renderFilter($('searchSender'), listed(senders), query.sender);
        $('searchKind').classList.toggle('chosen', query.kind !== '');
        $('searchKind').value = query.kind;
        const isFiltered = !isEmptyQuery(query);
        matching = isFiltered ? find(saved, query, { tagsOf: (item) => tags.of(item), senderOf }) : saved;
        const isNew = (item) => !item.seen;
        const hiddenNews = saved.filter(isNew).length - matching.filter(isNew).length;
        show($('searchFound'), isFiltered && matching.length > 0);
        setText($('searchCount'), isFiltered ? `${matching.length} of ${count(saved.length, 'thing', 'things')}` : '');
        setText($('searchNews'), hiddenNews > 0 ? `${count(hiddenNews, 'new thing is', 'new things are')} hidden by the search.` : '');
        show($('inboxNothing'), isFiltered && matching.length === 0);
        setText($('nothingText'), 'Nothing here matches. Clear the search to see everything in your Inbox.');
    }

    // ─── Showing it ───────────────────────────────────────────────────────

    const visible = () => matching.slice(0, shownItems);

    $('inboxMore').addEventListener('click', () => {
        const first = visible().length;
        shownItems += ITEMS;
        render();
        $('inboxList').children[first]?.querySelector('button')?.focus();
    });

    function markSeen() {
        if (!panes.isInFront('inbox') || document.visibilityState !== 'visible') return fresh.clear();
        const unseen = matching.filter((item) => !item.seen).map(({ id }) => id); // what the search hides stays new
        if (unseen.length === 0) return;
        unseen.forEach((id) => fresh.add(id));
        inbox.markSeen(unseen).catch((err) => console.warn("That this was seen couldn't be kept", err));
    }

    function renderComing() {
        const coming = inbox.items.filter((item) => item.state === 'receiving');
        show($('inboxComing'), coming.length > 0);
        if (coming.length === 0) return;
        const [item] = coming;
        setText(
            $('inboxComing'),
            coming.length === 1
                ? `On its way: ${titleOf(item)} from ${item.senderName}, ${Math.floor(inbox.progressOf(item).part * 100)}%`
                : `${count(coming.length, 'thing', 'things')} on their way. Activity shows how far they are.`,
        );
    }

    function render() {
        if (account.phase !== 'ready' && !panes.shown) {
            fresh.clear();
            select(false, false);
            searching = false;
            query = { ...NO_QUERY };
            pictures.keepOnly(new Set());
            handing.keepOnly(new Set());
            return;
        }
        look();
        markSeen();
        const items = visible();
        const ids = new Set(items.map((item) => item.id));
        const pickable = new Set(matching.map((item) => item.id));
        for (const id of selected.keys()) if (!pickable.has(id)) selected.delete(id);
        if (inbox.saved.length === 0) selecting = false;
        updateList($('inboxList'), items, ({ id, text, files }) => `${id} ${Boolean(text)} ${files.length}`, make, update);
        pictures.keepOnly(ids);
        handing.keepOnly(new Set([...ids, ...selected.keys()]));
        show($('keptIntro'), account.phase === 'signed-out');
        const cannot = inbox.canReceive === false && account.phase === 'ready';
        show($('inboxWhy'), cannot);
        setText($('inboxWhy'), cannot ? CANNOT_RECEIVE : '');
        show($('inboxEmpty'), inbox.saved.length === 0 && !cannot);
        show($('inboxMore'), matching.length > items.length);
        renderComing();
        renderSelection();
        panes.setCount('inbox', inbox.unread);
    }

    inbox.addEventListener('progress', renderComing);

    return { render };
}

/** Empties the Inbox, if that's what the person wants. */
export async function deleteAll(inbox) {
    const all = inbox.saved.map((item) => item.id);
    if (
        !(await ask(
            'Delete everything received here?',
            `Your Inbox on this device is emptied for good: ${count(all.length, 'thing', 'things')}. Your other devices keep what they have.`,
            'Delete all',
            true,
        ))
    )
        return false;
    await inbox.delete(all);
    return true;
}

export const CANNOT_RECEIVE = "This browser can't keep files for Plop, so nothing can be sent here. Private windows and older browsers can't. Sending works.";
