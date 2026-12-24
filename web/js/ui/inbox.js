// The Inbox: what other devices sent here, and what can be done with it.

import { find, isEmptyQuery, tagKey } from '../engine/finding.js';
import { findLinks } from '../engine/links.js';
import { isPicture, isVideo, titleOf } from '../engine/summary.js';
import { nameKey } from '../engine/tag-list.js';
import { $, announce, ask, busy, el, icon, openDialog, refocus, setError, setText, show, updateList } from './dom.js';
import { createHanding } from './handing.js';
import { createPictures } from './pictures.js';
import { createTagField, label } from './tagfield.js';
import { count, moment, names, problem, size, when } from './words.js';

/** What's shown at first, of everything and of one item. The rest comes on request. */
const ITEMS = 40;
const PICTURES = 9;
const FILES = 5;
/** Longer texts are cut short until they're opened. */
const LONG_TEXT = 700;
const LONG_LINES = 12;
const SAID_FOR = 2_000;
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
    const selected = new Set();
    let selecting = false;
    let shownItems = ITEMS;
    let searching = false;
    let query = { ...NO_QUERY };
    let matching = []; // what the Inbox holds, as far as it fits the search

    // ─── One item ─────────────────────────────────────────────────────────

    const button = (text, label, act, kind = 'quiet') => el('button', {
        type: 'button', className: `button small ${kind}`, 'aria-label': label, onclick: ({ currentTarget }) => run(currentTarget, act),
    }, text);

    /** Runs what a button does. A problem is told in the item, or in the open dialog. */
    async function run(from, act) {
        const place = from.closest('dialog')?.querySelector('.error') ?? from.closest('.item')?.querySelector('.error') ?? $('inboxError');
        await busy(from, async () => {
            setError(place, null);
            try {
                if (await act() !== 'copied') return;
                const { textContent: before } = from;
                setText(from, 'Copied');
                announce('Copied');
                setTimeout(() => setText(from, before), SAID_FOR);
            } catch (err) {
                setError(place, whatWentWrong(err));
            }
        });
    }

    const copyText = async (text) => {
        await handing.copyText(text);
        return 'copied';
    };
    const copyPicture = async (file) => {
        await handing.copyPicture(file);
        return 'copied';
    };

    /** A text as it was written, with its web addresses as links. */
    const linked = (text) => findLinks(text).map((part) => (part.link
        ? el('a', { href: part.link, target: '_blank', rel: 'noopener noreferrer', dir: 'ltr' }, part.text) : part.text));

    /** The address, if a message is nothing else. */
    function onlyLink({ text }) {
        const [first, ...rest] = findLinks(text.trim());
        return rest.length === 0 ? first?.link : null;
    }

    const makeLink = (address) => el('a', { className: 'link-card', href: address, target: '_blank', rel: 'noopener noreferrer' },
        icon('link'), el('span', { className: 'row-main' }, el('strong', {}, new URL(address).host.replace(/^www\./, '')), el('span', { className: 'address', dir: 'ltr' }, address)));

    function makeText(item) {
        const address = onlyLink(item);
        if (address) return [makeLink(address)];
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
        const toggle = el('button', { type: 'button', className: 'link', 'aria-expanded': 'false', onclick: () => {
            isOpen = !isOpen;
            if (isOpen) text.replaceChildren(...linked(item.text));
            else showShort();
            setText(toggle, isOpen ? 'Show less' : 'Show all');
            toggle.setAttribute('aria-expanded', isOpen);
        } }, 'Show all');
        return [text, toggle];
    }

    /** Small pictures are made only once they come near what's in view. */
    const inView = new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
            if (!isIntersecting) continue;
            inView.unobserve(target);
            target.load();
        }
    }, { root: $('inboxView'), rootMargin: '400px 0px' });

    /** A photo, or a video with a play mark on one of its first frames. Without a picture there's its name. */
    function makePicture(item, index) {
        const file = item.files[index];
        const ofVideo = isVideo(file);
        const tile = el('button', { type: 'button', className: 'picture', 'aria-label': `${ofVideo ? 'Open the video' : 'Open'} ${file.name}`, onclick: () => openFile(item, index) }, icon(ofVideo ? 'video' : 'picture'));
        tile.load = async () => {
            const url = await pictures.small(item, index);
            if (!tile.isConnected) return;
            if (!url) tile.append(el('bdi', { className: 'picture-name' }, file.name));
            else tile.replaceChildren(el('img', { src: url, alt: '', draggable: false }), ofVideo ? el('span', { className: 'play' }, icon('play')) : '');
        };
        inView.observe(tile);
        return el('li', {}, tile);
    }

    const makeFile = (item, index) => {
        const file = item.files[index];
        const ending = file.name.match(ENDING)?.[1];
        return el('li', {}, el('button', { type: 'button', className: 'file', onclick: () => openFile(item, index) },
            el('span', { className: 'ending', 'aria-hidden': 'true' }, ending?.toUpperCase() ?? icon('file')), el('bdi', { className: 'file-name' }, file.name), el('span', { className: 'size' }, size(file.size))));
    };

    const isVisual = (file) => isPicture(file) || isVideo(file);

    /** Photos and videos side by side, the other files below each other, and only so many of each at first. */
    function makeFiles(item) {
        const all = item.files.map((_, index) => index);
        const groups = [
            ['pictures', 'Photos and videos', all.filter((i) => isVisual(item.files[i])), PICTURES, makePicture],
            ['files', 'Files', all.filter((i) => !isVisual(item.files[i])), FILES, makeFile],
        ];
        return groups.filter(([, , indexes]) => indexes.length > 0).flatMap(([className, label, indexes, most, make]) => {
            const list = el('ul', { className, 'aria-label': label }, ...indexes.slice(0, most).map((i) => make(item, i)));
            const rest = indexes.slice(most);
            if (rest.length === 0) return [list];
            const more = el('button', { type: 'button', className: 'link', onclick: () => {
                const added = rest.map((i) => make(item, i));
                list.append(...added);
                more.remove();
                added[0].querySelector('button').focus();
            } }, `Show ${rest.length} more`);
            return [list, more];
        });
    }

    /** Such as "This message and its 2 files are". */
    function whatItIs({ text, files }) {
        if (!text) return files.length === 1 ? 'This file is' : `These ${files.length} files are`;
        return files.length === 0 ? 'This message is' : `This message and its ${files.length === 1 ? 'file' : `${files.length} files`} are`;
    }

    async function remove(items, next) {
        const called = items.slice(0, NAMED).map((item) => `“${titleOf(item)}”`);
        if (items.length > NAMED) called.push(`${items.length - NAMED} more`);
        const [title, what] = items.length === 1 ? [`Delete ${called[0]}?`, whatItIs(items[0])] : [`Delete ${items.length} things?`, `${names(called)} are`];
        const stays = 'What was saved outside of Plop stays, and so does what is on your other devices.';
        if (!await ask(title, `${what} deleted from this device for good. ${stays}`, 'Delete', true)) return;
        await inbox.delete(items.map((item) => item.id));
        announce('Deleted');
        render();
        next();
    }

    function make(item) {
        const [file] = item.files;
        const { id } = item;
        const others = () => {
            const place = visible().findIndex((i) => i.id === id);
            return () => refocus($('inboxList').children[Math.min(place, visible().length - 1)]?.querySelector('.buttons button') ?? $('inboxTitle'));
        };
        const about = ` ${titleOf(item)}`;
        return el('li', { className: 'card item' },
            el('div', { className: 'item-head' },
                el('label', { className: 'pick', hidden: true }, el('input', { type: 'checkbox', onchange: ({ target }) => pick(id, target.checked) }), el('span', { className: 'unseen' }, `Select${about}`)),
                el('p', { className: 'item-from' }, el('bdi', {}, item.senderName)),
                el('span', { className: 'new', hidden: true }, 'New'),
                el('time', { className: 'size', dateTime: new Date(item.at).toISOString(), title: when(item.at) }, moment(item.at))),
            ...(item.text ? makeText(item) : []),
            ...makeFiles(item),
            el('ul', { className: 'item-tags', 'aria-label': 'Tags' }),
            el('p', { className: 'hint gone', hidden: true }, 'The browser removed the files of this, so only what you see here is left.'),
            el('p', { className: 'hint moves', hidden: true }),
            el('p', { className: 'error', role: 'alert', hidden: true }),
            el('div', { className: 'buttons' },
                button('Share', `Share${about}`, () => handing.share(whatToShare([item]))),
                item.files.length > 0 && button('Save', `Save${about}`, () => handing.save(handing.filesOf([item]))),
                item.text && button(item.files.length > 0 ? 'Copy text' : 'Copy', `Copy the text of${about}`, () => copyText(item.text)),
                !item.text && item.files.length === 1 && handing.canCopyPicture(file) && button('Copy', `Copy${about}`, () => copyPicture(handing.filesOf([item])[0])),
                button('Tags', `Tags of${about}`, () => editTags(id)),
                button('Delete', `Delete${about}`, () => remove([item], others()), 'danger')));
    }

    /** What the share sheet gets, or null if it can't take this. A message and files at once lose one of them in some apps. */
    function whatToShare(items) {
        const withFiles = items.filter((item) => item.files.length > 0);
        if (withFiles.length === 0) return handing.canShareText() && items.length > 0 ? { text: items.map((item) => item.text).join('\n\n') } : null;
        if (withFiles.length < items.length) return null;
        const files = handing.filesOf(items);
        return handing.canShare(files) ? { files } : null;
    }

    /** What can be saved, or null. */
    function whatToSave(items) {
        const files = items.length > 0 && items.every((item) => item.files.length > 0) ? handing.filesOf(items) : null;
        return handing.canSave(files) ? files : null;
    }

    function update(row, item) {
        show(row.querySelector('.new'), !item.seen || fresh.has(item.id));
        show(row.querySelector('.pick'), selecting);
        row.querySelector('.pick input').checked = selected.has(item.id);
        row.classList.toggle('picked', selected.has(item.id));
        show(row.querySelector(':scope > .buttons'), !selecting);
        updateList(row.querySelector('.item-tags'), tags.of(item), ({ id, name, color }) => `${id} ${name} ${color}`, label, () => {});
        show(row.querySelector('[aria-label^="Tags of"]'), account.phase === 'ready');
        const moves = moving.about(item);
        setText(row.querySelector('.moves'), moves);
        show(row.querySelector('.moves'), Boolean(moves));
        const [shareButton, saveButton] = row.querySelectorAll(':scope > .buttons .button');
        show(shareButton, Boolean(whatToShare([item])));
        if (item.files.length === 0) return;
        show(saveButton, Boolean(whatToSave([item])));
        show(row.querySelector('.gone'), handing.isGone(item));
    }

    // ─── Its tags ─────────────────────────────────────────────────────────

    const tagField = createTagField({ tags, chips: $('itemTagList'), input: $('itemTag'), suggestions: $('itemTagSuggestions'), onChange: () => {} });
    let tagging = null; // the ID of the thing whose tags are open, and the tags it had

    function editTags(id) {
        const had = tags.of(inbox.saved.find((item) => item.id === id));
        tagging = { id, had };
        tagField.value = had;
        setError($('itemTagsError'), null);
        openDialog($('itemTagsDialog'));
        $('itemTagsTitle').focus();
    }

    $('itemTagsForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        await busy($('itemTagsSave'), async () => {
            tagField.commit();
            const { id, had } = tagging;
            const chosen = tagField.value;
            const isIn = (list, tag) => list.some((other) => (tag.id && other.id ? tag.id === other.id : nameKey(tag.name) === nameKey(other.name)));
            const item = inbox.saved.find((i) => i.id === id);
            try {
                if (item) await tags.put(item, { add: chosen.filter((tag) => !isIn(had, tag)).map(({ name }) => name), remove: had.filter((tag) => !isIn(chosen, tag)) });
                $('itemTagsDialog').close();
            } catch (err) {
                setError($('itemTagsError'), problem(err));
            }
        });
    });
    $('itemTagsCancel').addEventListener('click', () => $('itemTagsDialog').close());

    // ─── One file ─────────────────────────────────────────────────────────

    let opened = null; // its address, for the preview

    function openFile(item, index) {
        const file = item.files[index];
        const whole = handing.filesOf([item])?.[index];
        if (!whole || whole === 'gone') return;
        const preview = $('filePreview');
        const failed = () => {
            preview.replaceChildren();
            show(preview, false);
            setText($('fileText'), `${size(file.size)}. This browser can't show it, but another app may.`);
        };
        const isShown = isPicture(file) || isVideo(file);
        setText($('fileTitle'), file.name);
        setText($('fileText'), size(file.size));
        setError($('fileError'), null);
        show(preview, isShown);
        opened = isShown ? URL.createObjectURL(whole) : null;
        if (isPicture(file)) preview.replaceChildren(el('img', { src: opened, alt: file.name, onerror: failed }));
        else if (isVideo(file)) preview.replaceChildren(el('video', { src: opened, controls: true, playsInline: true, preload: 'metadata', onerror: failed }));
        const files = [whole];
        const connect = (name, isPossible, act) => {
            show($(name), isPossible);
            $(name).onclick = () => run($(name), act);
        };
        connect('fileShare', handing.canShare(files), () => handing.share({ files }));
        connect('fileSave', handing.canSave(files), () => handing.save(files));
        connect('fileCopy', handing.canCopyPicture(file), () => copyPicture(whole));
        openDialog($('fileDialog'), () => {
            preview.replaceChildren();
            if (opened) URL.revokeObjectURL(opened);
            opened = null;
        });
        $('fileTitle').focus();
    }

    $('fileClose').addEventListener('click', () => $('fileDialog').close());

    // ─── Several items ────────────────────────────────────────────────────

    function pick(id, isPicked) {
        if (isPicked) selected.add(id);
        else selected.delete(id);
        render();
    }

    function select(on, isNews = true) {
        selecting = on;
        selected.clear();
        if (isNews) render();
    }

    /** Only what the search shows can be picked, so nothing is deleted or moved unseen. */
    const picked = () => matching.filter((item) => selected.has(item.id));

    $('inboxSelect').addEventListener('click', () => select(!selecting));
    $('selectionShare').addEventListener('click', () => run($('selectionShare'), () => handing.share(whatToShare(picked()))));
    $('selectionSave').addEventListener('click', () => run($('selectionSave'), () => handing.save(whatToSave(picked()))));
    const canMove = () => account.phase === 'ready' && mover.places.length > 0;
    $('selectionAll').addEventListener('click', () => {
        const isAll = selected.size === matching.length;
        selected.clear();
        if (!isAll) matching.forEach((item) => selected.add(item.id));
        render();
    });
    $('selectionMove').addEventListener('click', () => run($('selectionMove'), async () => {
        if (await moving.move(picked().filter(moving.canMove)) !== 'yes') return;
        select(false);
        $('inboxTitle').focus();
    }));
    $('selectionDelete').addEventListener('click', () => run($('selectionDelete'), () => remove(picked(), () => {
        select(false);
        $('inboxTitle').focus();
    })));

    $('keptErase').addEventListener('click', () => run($('keptErase'), () => deleteAll(inbox)));

    function renderSelection() {
        show($('inboxSelect'), selecting || inbox.saved.length > (canMove() ? 0 : 1));
        setText($('inboxSelect'), selecting ? 'Done' : 'Select');
        show($('selection'), selecting);
        if (!selecting) return;
        const items = picked();
        setText($('selectionText'), items.length === 0 ? `Choose what to share${handing.sharesInstead ? '' : ', save'}${canMove() ? ', move' : ''} or delete.` : `${items.length} selected`);
        show($('selectionSave'), !handing.sharesInstead);
        setText($('selectionAll'), items.length === matching.length ? 'Select none' : 'Select all');
        show($('selectionMove'), canMove());
        $('selectionMove').disabled = !items.some(moving.canMove);
        $('selectionShare').disabled = !whatToShare(items);
        $('selectionSave').disabled = !whatToSave(items);
        $('selectionDelete').disabled = items.length === 0;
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
    for (const [id, field] of [['searchTag', 'tag'], ['searchSender', 'sender'], ['searchKind', 'kind']]) {
        $(id).addEventListener('change', () => search({ [field]: $(id).value }));
    }
    ['searchClear', 'nothingClear'].forEach((id) => $(id).addEventListener('click', clearSearch));

    /** Fills a filter with what's there to choose. Its first entry stands for everything. */
    function renderFilter(select, options, value) {
        if (document.activeElement !== select || select.value !== value) {
            const all = { key: '', name: select.options[0].text };
            updateList(select, [all, ...options], ({ key }) => key, ({ key }) => el('option', { value: key }), (option, { name }) => setText(option, name));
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
        setText($('inboxComing'), coming.length === 1
            ? `On its way: ${titleOf(item)} from ${item.senderName}, ${Math.floor(inbox.progressOf(item).part * 100)}%` : `${count(coming.length, 'thing', 'things')} on their way. Activity shows how far they are.`);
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
        for (const id of selected) if (!pickable.has(id)) selected.delete(id);
        if (inbox.saved.length === 0) selecting = false;
        updateList($('inboxList'), items, (item) => item.id, make, update);
        pictures.keepOnly(ids);
        handing.keepOnly(ids);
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
    if (!await ask('Delete everything received here?', `Your Inbox on this device is emptied for good: ${count(all.length, 'thing', 'things')}. Your other devices keep what they have.`, 'Delete all', true)) return false;
    await inbox.delete(all);
    return true;
}

export const CANNOT_RECEIVE = "This browser can't keep files for Plop, so nothing can be sent here. Private windows and older browsers can't. Sending works.";
