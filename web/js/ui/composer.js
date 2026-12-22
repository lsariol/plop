// Writing a message and choosing files, and where they go.

import { MAX_FILES, MAX_TAGS, MAX_TAG_LENGTH, MAX_TEXT } from '../engine/content.js';
import { utf8, wellFormed } from '../engine/bytes.js';
import { $, el, icon, setError, setText, show, updateList } from './dom.js';
import { local } from './storage.js';
import { count, duration, problem, size } from './words.js';

const DRAFT = 'plop-draft';
/** Bigger pictures would take too much memory just for a thumbnail. */
const MAX_THUMBNAIL = 25e6;

const fileIcon = (file) => (/^(image|video)\//.test(file.type) ? 'picture' : 'file');

export function createComposer({ account, outbox, onSent }) {
    let files = []; // {key, file, thumbnail}
    let tags = [];
    let destination = null;
    let chosenBefore = []; // names of files that have to be chosen again
    let nextKey = 0;

    // ─── The draft ────────────────────────────────────────────────────────

    /** Keeps what was typed for when Plop is closed. Files can't be kept, only their names. */
    function saveDraft() {
        const names = [...files.map((f) => f.file.name), ...chosenBefore];
        const draft = { text: $('message').value, tags, destination, files: names };
        local.set(DRAFT, JSON.stringify(draft));
    }

    function loadDraft() {
        try {
            const draft = JSON.parse(local.get(DRAFT));
            if (!draft) return;
            $('message').value = draft.text;
            ({ tags, destination } = draft);
            chosenBefore = draft.files;
        } catch {
            local.remove(DRAFT);
        }
    }

    function clear() {
        files.forEach((f) => f.thumbnail && URL.revokeObjectURL(f.thumbnail));
        files = [];
        tags = [];
        chosenBefore = [];
        $('message').value = '';
        $('tag').value = '';
        saveDraft();
    }

    // ─── Files and tags ───────────────────────────────────────────────────

    function addFiles(list) {
        const room = MAX_FILES - files.length;
        for (const file of [...list].slice(0, room)) {
            const thumbnail = file.type.startsWith('image/') && file.size <= MAX_THUMBNAIL ? URL.createObjectURL(file) : null;
            files.push({ key: String(nextKey++), file, thumbnail });
        }
        chosenBefore = [];
        setError($('composerError'), list.length > room ? `Up to ${MAX_FILES} files fit in one go.` : null);
        saveDraft();
        render();
    }

    function removeFile(entry) {
        if (entry.thumbnail) URL.revokeObjectURL(entry.thumbnail);
        files = files.filter((f) => f !== entry);
        saveDraft();
        render();
        $('addFiles').focus();
    }

    function addTag() {
        for (const typed of $('tag').value.split(',')) {
            const tag = [...typed.trim()].slice(0, MAX_TAG_LENGTH).join('');
            if (tag && !tags.includes(tag) && tags.length < MAX_TAGS) tags = [...tags, tag];
        }
        $('tag').value = '';
        saveDraft();
        render();
    }

    function removeTag(tag) {
        tags = tags.filter((t) => t !== tag);
        saveDraft();
        render();
        $('tag').focus();
    }

    // ─── Sending ──────────────────────────────────────────────────────────

    const total = () => files.reduce((sum, f) => sum + f.file.size, 0);

    /** The most this account and the chosen device take at once. */
    function limits() {
        const policy = account.info?.policy;
        const most = policy ? Math.min(policy.max_transfer_bytes, policy.policy === 'relay' ? Infinity : policy.pending_bytes) : Infinity;
        return { most, mostPerFile: account.device(destination)?.capabilities?.max_file_bytes ?? Infinity };
    }

    /** What's wrong with sending this now, if anything. */
    function objection(text) {
        const device = account.device(destination);
        if (!account.canSendTo(destination)) return 'Choose where to send this.';
        if (!text.trim() && files.length === 0) return 'Type a message or add a file first.';
        if (utf8(text).length > MAX_TEXT) return 'This message is too long. Save it as a file and send that.';
        const { most, mostPerFile } = limits();
        if (total() > most) return `Together these files are ${size(total())}. Up to ${size(most)} can be sent at once.`;
        const tooBig = files.find((f) => f.file.size > mostPerFile);
        if (tooBig) return `“${device.name}” takes files up to ${size(mostPerFile)}, and “${tooBig.file.name}” is ${size(tooBig.file.size)}.`;
        if (account.info?.policy.policy === 'relay' && !device.online) return `“${device.name}” is offline. Open Plop there first.`;
        return null;
    }

    async function send() {
        addTag();
        const text = wellFormed($('message').value);
        const wrong = objection(text);
        setError($('composerError'), wrong);
        if (wrong) return;
        const content = { text: text.trim() ? text : '', tags, files: files.map((f) => f.file) };
        clear();
        render();
        try {
            await outbox.send(account.device(destination), content);
        } catch (err) {
            fill(content);
            return setError($('composerError'), problem(err));
        }
        onSent();
    }

    function fill(content) {
        clear();
        $('message').value = content.text;
        tags = [...content.tags];
        addFiles(content.files);
    }

    /** Puts a failed send back here to change it, without the files that can't be read any more. */
    async function edit(send) {
        const { record, content } = send;
        const { readable, lost } = await send.sortFiles();
        if (account.canSendTo(record.destination)) destination = record.destination;
        fill({ text: record.text, tags: record.tags, files: readable });
        chosenBefore = content || record.files === 0 ? lost.map((f) => f.name) : [record.title];
        saveDraft();
        render();
        $('message').focus();
    }

    // ─── Showing it ───────────────────────────────────────────────────────

    function renderDestinations() {
        const devices = account.destinations.sort((a, b) => a.name.localeCompare(b.name));
        // While the list hasn't loaded, the draft's choice stands.
        if (devices.length > 0 && !account.canSendTo(destination)) destination = (devices.find((d) => d.online) ?? devices[0]).id;
        show($('destinations'), devices.length > 0);
        updateList($('destinationList'), devices, (d) => d.id,
            (d) => el('label', { className: 'row destination' },
                el('input', { type: 'radio', name: 'destination', value: d.id, onchange: () => {
                    destination = d.id;
                    saveDraft();
                    render();
                } }),
                el('span', { className: 'row-main row-title' }), el('span')),
            (row, d) => {
                const [radio, name, online] = row.children;
                radio.checked = d.id === destination;
                setText(name, d.name);
                setText(online, d.online ? 'Online' : 'Offline');
                online.className = d.online ? 'online' : 'offline';
            });
        return devices.length > 0;
    }

    function hint(canSend) {
        if (!canSend) return "There's no PC here yet. Install Plop on yours, then add it in Settings.";
        const device = account.device(destination);
        if (!device || device.online || !account.connected) return '';
        const hold = account.info?.policy.hold_seconds;
        const { name } = device;
        return hold ? `“${name}” is offline. It gets this when it's back, within ${duration(hold)}.` : `“${name}” is offline. It gets this when it's back.`;
    }

    function render() {
        if (account.phase !== 'ready') return;
        const canSend = renderDestinations();
        updateList($('fileList'), files, (f) => f.key,
            (f) => el('li', { className: 'row' },
                f.thumbnail ? el('img', { className: 'thumbnail', src: f.thumbnail, alt: '', loading: 'lazy', onerror: ({ target }) => target.replaceWith(icon('picture')) }) : icon(fileIcon(f.file)),
                el('span', { className: 'row-main' }, f.file.name),
                el('span', { className: 'size' }, size(f.file.size)),
                el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${f.file.name}`, onclick: () => removeFile(f) }, icon('close'))),
            () => {});
        setText($('filesTotal'), files.length > 1 ? `${count(files.length, 'file', 'files')}, ${size(total())}` : '');
        const again = chosenBefore.length > 0;
        show($('filesAgain'), again);
        setText($('filesAgain'), again ? `Choose your files again: ${chosenBefore.slice(0, 3).join(', ')}${chosenBefore.length > 3 ? ` and ${chosenBefore.length - 3} more` : ''}` : '');
        updateList($('tagList'), tags, (tag) => tag,
            (tag) => el('li', {}, el('button', { type: 'button', className: 'tag', 'aria-label': `Remove tag ${tag}`, onclick: () => removeTag(tag) }, tag, icon('close'))),
            () => {});
        setText($('composerHint'), hint(canSend));
        $('sendButton').disabled = !canSend;
    }

    // ─── Input ────────────────────────────────────────────────────────────

    $('composer').addEventListener('submit', (event) => {
        event.preventDefault();
        send();
    });
    $('message').addEventListener('input', saveDraft);
    $('message').addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) $('composer').requestSubmit();
    });
    $('tag').addEventListener('keydown', (event) => {
        if ((event.key !== 'Enter' && event.key !== ',') || event.isComposing) return;
        event.preventDefault();
        addTag();
    });
    $('tag').addEventListener('blur', addTag);
    $('addFiles').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', () => {
        addFiles($('fileInput').files);
        $('fileInput').value = '';
    });

    const shown = () => !$('sendView').hidden && !document.querySelector('dialog[open]');
    document.addEventListener('paste', (event) => {
        if (!shown() || event.clipboardData.files.length === 0) return;
        event.preventDefault();
        addFiles(event.clipboardData.files);
    });
    document.addEventListener('dragover', (event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = shown() ? 'copy' : 'none';
        $('composer').classList.toggle('dropping', shown());
    });
    document.addEventListener('dragleave', (event) => {
        if (!event.relatedTarget) $('composer').classList.remove('dropping');
    });
    document.addEventListener('drop', (event) => {
        event.preventDefault();
        $('composer').classList.remove('dropping');
        if (shown()) addFiles(event.dataTransfer.files);
    });

    loadDraft();
    function erase() {
        clear();
        destination = null;
        saveDraft();
    }
    account.addEventListener('forgotten', erase);

    return {
        render,
        edit,
        erase,
        get isEmpty() { return !$('message').value.trim() && files.length === 0; },
        get holdsFiles() { return files.length > 0; },
    };
}
