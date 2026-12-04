// The send page: one composer, a destination picker, and recent transfers.

const state = {
    files: new Map(),   // key (name|size|lastModified) → File
    tags: new Set(),
    desktops: [],
    limits: { max_upload_bytes: 0, max_files: 20, max_text_bytes: 0 },
    draftKey: newDraftKey(),
    sending: false,
};

const $ = (id) => document.getElementById(id);
const sendForm      = $('sendForm');
const messageInput  = $('message');
const uploadBox     = $('uploadBox');
const fileInput     = $('fileInput');
const previewGrid   = $('previewGrid');
const attachSummary = $('attachSummary');
const limitHint     = $('limitHint');
const tagsInput     = $('tagsInput');
const tagsContainer = $('tagsContainer');
const targetSelect  = $('targetSelect');
const targetState   = $('targetState');
const sendBtn       = $('sendBtn');
const statusMessage = $('statusMessage');
const sendProgress  = $('sendProgress');
const progressBar   = $('progressBar');
const progressText  = $('progressText');
const transferList  = $('transferList');
const transferEmpty = $('transferEmpty');

const TARGET_KEY = 'plop.target';

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    registerServiceWorker();
    await Promise.all([loadSession(), loadDesktops()]);
    loadTransfers();
    connectStatusEvents();
    messageInput.focus();
    // A computer coming online sends no event, so check now and then while the page is in view.
    setInterval(() => {
        if (document.visibilityState === 'visible') loadDesktops();
    }, 30000);
});

function setupEventListeners() {
    uploadBox.addEventListener('click', () => fileInput.click());
    uploadBox.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
        }
    });
    fileInput.addEventListener('change', (e) => {
        handleFiles(e.target.files);
        fileInput.value = '';
    });

    uploadBox.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadBox.classList.add('drag-over');
    });
    uploadBox.addEventListener('dragleave', () => uploadBox.classList.remove('drag-over'));
    uploadBox.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadBox.classList.remove('drag-over');
        handleFiles(e.dataTransfer.files);
    });

    // Pasting a screenshot or file anywhere attaches it; text pastes as usual.
    document.addEventListener('paste', (e) => {
        const files = e.clipboardData && e.clipboardData.files;
        if (files && files.length > 0) {
            e.preventDefault();
            handleFiles(files);
        }
    });

    tagsInput.addEventListener('keydown', handleTagInput);
    targetSelect.addEventListener('change', () => {
        try { localStorage.setItem(TARGET_KEY, targetSelect.value); } catch (_) {}
        showTargetState();
    });
    sendForm.addEventListener('submit', handleSubmit);

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            loadDesktops();
            loadTransfers();
        }
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') clearStatus();
    });
}

// ─── Session, desktops ────────────────────────────────────────────────────

async function getJSON(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (res.status === 401) {
        window.location.href = '/login';
        throw new Error('signed out');
    }
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.json();
}

async function loadSession() {
    try {
        state.limits = await getJSON('/session');
        limitHint.textContent = `Or paste or drop them here · up to ${formatSize(state.limits.max_upload_bytes)} in total`;
        updateAttachSummary();
    } catch (_) { /* limits stay unknown; the server still enforces them */ }
}

async function loadDesktops() {
    let desktops;
    try {
        desktops = await getJSON('/desktops');
    } catch (_) {
        return;
    }
    const sameList = listKey(desktops) === listKey(state.desktops);
    state.desktops = desktops;
    $('onboarding').hidden = desktops.length > 0;
    // Only the online state changed: leave the picker alone, in case it's open.
    if (sameList && desktops.length > 0) {
        showTargetState();
        return;
    }

    const previous = targetSelect.value || readStoredTarget();
    targetSelect.innerHTML = '';
    if (desktops.length === 0) {
        targetSelect.appendChild(new Option('The first computer you pair', ''));
        targetSelect.disabled = true;
    } else {
        targetSelect.disabled = false;
        for (const d of desktops) {
            const label = d.name + (d.is_default ? ' (default)' : '');
            targetSelect.appendChild(new Option(label, d.id));
        }
        const keep = desktops.find((d) => d.id === previous) || desktops.find((d) => d.is_default) || desktops[0];
        targetSelect.value = keep.id;
    }
    showTargetState();
}

// listKey is what the picker shows of a list of desktops.
function listKey(desktops) {
    return desktops.map((d) => `${d.id}:${d.name}:${d.is_default}`).join('|');
}

function readStoredTarget() {
    try { return localStorage.getItem(TARGET_KEY) || ''; } catch (_) { return ''; }
}

function selectedDesktop() {
    return state.desktops.find((d) => d.id === targetSelect.value);
}

function showTargetState() {
    const d = selectedDesktop();
    if (!d) {
        targetState.textContent = '';
        targetState.className = 'target-state';
        return;
    }
    if (d.online) {
        targetState.textContent = 'Online';
        targetState.className = 'target-state online';
    } else {
        targetState.textContent = d.last_seen_at ? `Offline · last seen ${formatAgo(d.last_seen_at)}` : 'Offline';
        targetState.className = 'target-state offline';
    }
}

// ─── Files ────────────────────────────────────────────────────────────────

function fileKey(f) {
    return `${f.name}|${f.size}|${f.lastModified}`;
}

function handleFiles(files) {
    const repeated = [];
    for (const file of files) {
        const key = fileKey(file);
        if (state.files.has(key)) {
            repeated.push(file.name);
            continue;
        }
        state.files.set(key, file);
    }
    if (repeated.length > 0) {
        showStatus(`Already attached: ${repeated.join(', ')}`, 'info');
    }
    renderFiles();
}

function totalBytes() {
    let n = new Blob([messageInput.value]).size;
    state.files.forEach((f) => { n += f.size; });
    return n;
}

function renderFiles() {
    previewGrid.querySelectorAll('img[data-object-url]').forEach((img) => URL.revokeObjectURL(img.dataset.objectUrl));
    previewGrid.innerHTML = '';
    uploadBox.classList.toggle('has-files', state.files.size > 0);
    previewGrid.hidden = state.files.size === 0;

    state.files.forEach((file, key) => {
        const item = document.createElement('div');
        item.className = 'preview-item';

        if (file.type.startsWith('image/')) {
            const url = URL.createObjectURL(file);
            const img = document.createElement('img');
            img.alt = file.name;
            img.loading = 'lazy';
            img.src = url;
            img.dataset.objectUrl = url;
            item.appendChild(img);
        } else {
            item.classList.add('file-card');
            const icon = document.createElement('div');
            icon.className = 'file-icon';
            icon.textContent = fileIcon(file);
            const name = document.createElement('div');
            name.className = 'file-name';
            name.textContent = file.name;
            item.append(icon, name);
        }

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'preview-remove';
        removeBtn.setAttribute('aria-label', `Remove ${file.name}`);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', () => {
            state.files.delete(key);
            renderFiles();
        });
        item.appendChild(removeBtn);
        previewGrid.appendChild(item);
    });
    updateAttachSummary();
}

function updateAttachSummary() {
    attachSummary.hidden = state.files.size === 0;
    if (state.files.size === 0) {
        attachSummary.textContent = '';
        attachSummary.classList.remove('over');
        return;
    }
    let size = 0;
    state.files.forEach((f) => { size += f.size; });
    const max = state.limits.max_upload_bytes;
    const count = `${state.files.size} file${state.files.size === 1 ? '' : 's'} · ${formatSize(size)}`;
    attachSummary.textContent = max ? `${count} of ${formatSize(max)}` : count;
    attachSummary.classList.toggle('over', !!max && totalBytes() > max);
}

function fileIcon(file) {
    const t = file.type;
    if (t.startsWith('video/')) return 'video';
    if (t.startsWith('audio/')) return 'audio';
    if (t === 'application/pdf') return 'pdf';
    if (t.includes('zip') || t.includes('archive') || t.includes('compressed')) return 'zip';
    if (t.includes('word') || t.includes('document')) return 'doc';
    if (t.includes('sheet') || t.includes('excel')) return 'xls';
    return 'file';
}

// ─── Tags ─────────────────────────────────────────────────────────────────

function handleTagInput(e) {
    if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        commitTagInput();
    }
}

// commitTagInput turns what's typed in the tag box into tags, so a tag that was
// typed but not confirmed with Enter is still sent.
function commitTagInput() {
    for (const raw of tagsInput.value.split(',')) {
        const tag = raw.trim();
        if (tag) state.tags.add(tag);
    }
    tagsInput.value = '';
    renderTags();
}

function renderTags() {
    tagsContainer.innerHTML = '';
    state.tags.forEach((tag) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'tag-chip';
        chip.setAttribute('aria-label', `Remove tag ${tag}`);
        chip.append(document.createTextNode(tag + ' '));
        const x = document.createElement('span');
        x.className = 'remove';
        x.setAttribute('aria-hidden', 'true');
        x.textContent = '×';
        chip.appendChild(x);
        chip.addEventListener('click', () => {
            state.tags.delete(tag);
            renderTags();
        });
        tagsContainer.appendChild(chip);
    });
}

// ─── Sending ──────────────────────────────────────────────────────────────

async function handleSubmit(e) {
    e.preventDefault();
    if (state.sending) return;
    commitTagInput();

    const message = messageInput.value.trim();
    if (!message && state.files.size === 0) {
        showStatus('Add a message or attach at least one file.', 'error');
        messageInput.focus();
        return;
    }
    const max = state.limits.max_upload_bytes;
    if (max && totalBytes() > max) {
        showStatus(`That's more than ${formatSize(max)}. Send fewer or smaller files at a time.`, 'error');
        return;
    }
    if (state.files.size > state.limits.max_files) {
        showStatus(`Send at most ${state.limits.max_files} files at a time.`, 'error');
        return;
    }

    // The key goes first: a retry of this draft returns the transfer already made.
    const form = new FormData();
    form.append('idempotency_key', state.draftKey);
    if (targetSelect.value) form.append('desktop_id', targetSelect.value);
    form.append('text', message);
    form.append('tags', Array.from(state.tags).join(','));
    state.files.forEach((file) => form.append('files', file));

    setSending(true);
    clearStatus();
    let res;
    try {
        res = await upload(form);
    } catch (_) {
        setSending(false);
        showStatus("Couldn't reach the server. Your message is still here; try again.", 'error');
        return;
    }
    setSending(false);

    if (res.status === 401) {
        window.location.href = '/login';
        return;
    }
    if (res.status !== 202) {
        showStatus(uploadError(res), 'error');
        return;
    }

    const name = desktopName(res.body.desktop_id);
    if (!res.body.desktop_id) {
        showStatus('Sent. It will go to the first computer you pair.', 'success');
    } else if (res.body.desktop_connected) {
        showStatus(`Sent. Delivering to ${name}…`, 'success');
    } else {
        showStatus(`Sent. ${name} is offline; it gets this when it's back (within ${formatDuration(state.limits.payload_ttl_secs)}).`, 'info');
    }
    clearDraft();
    loadTransfers();
}

// upload posts the form with XMLHttpRequest, which, unlike fetch, reports upload progress.
function upload(form) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/upload');
        xhr.withCredentials = true;
        xhr.upload.addEventListener('progress', (e) => {
            if (!e.lengthComputable) return;
            const pct = Math.round((e.loaded / e.total) * 100);
            progressBar.value = pct;
            progressText.textContent = `Uploading… ${pct}%`;
        });
        xhr.addEventListener('load', () => {
            let body = {};
            try { body = JSON.parse(xhr.responseText); } catch (_) {}
            resolve({ status: xhr.status, body });
        });
        xhr.addEventListener('error', () => reject(new Error('network')));
        xhr.addEventListener('abort', () => reject(new Error('aborted')));
        xhr.send(form);
    });
}

function uploadError(res) {
    if (res.body && res.body.error) return capitalize(res.body.error) + '.';
    // Cloudflare answers an oversized body with its own HTML 413, which has no JSON error.
    if (res.status === 413) return 'Too large to upload in one go. Send fewer or smaller files at a time.';
    return `Upload failed (${res.status}). Your message is still here; try again.`;
}

function setSending(on) {
    state.sending = on;
    sendBtn.disabled = on;
    sendBtn.textContent = on ? 'Sending…' : 'Send';
    sendProgress.hidden = !on;
    progressBar.value = 0;
    progressText.textContent = on ? 'Uploading…' : '';
}

function clearDraft() {
    messageInput.value = '';
    state.files.clear();
    state.tags.clear();
    state.draftKey = newDraftKey();
    renderFiles();
    renderTags();
    messageInput.focus();
}

function newDraftKey() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// ─── Recent transfers ─────────────────────────────────────────────────────

const STATUS_TEXT = {
    queued: 'Waiting',
    delivered: 'Delivered',
    failed: 'Failed',
    expired: 'Expired',
    canceled: 'Canceled',
};

async function loadTransfers() {
    let list;
    try {
        list = await getJSON('/transfers');
    } catch (_) {
        return;
    }
    transferList.innerHTML = '';
    transferEmpty.hidden = list.length > 0;
    for (const t of list) transferList.appendChild(transferItem(t));
}

function transferItem(t) {
    const li = document.createElement('li');
    li.className = 'transfer-item';

    const main = document.createElement('div');
    main.className = 'transfer-main';
    const title = document.createElement('div');
    title.className = 'transfer-title';
    title.textContent = transferTitle(t);
    const meta = document.createElement('div');
    meta.className = 'transfer-meta';
    const size = t.files.reduce((n, f) => n + f.size, 0);
    const to = t.desktop_name || (t.desktop_id ? 'a removed computer' : 'your first computer');
    meta.textContent = `to ${to} · ${formatAgo(t.created_at)} · ${formatSize(size)}`;
    main.append(title, meta);
    if (t.status === 'failed' && t.last_error) {
        const err = document.createElement('div');
        err.className = 'transfer-error';
        err.textContent = t.last_error;
        main.appendChild(err);
    }

    const side = document.createElement('div');
    side.className = 'transfer-side';
    const badge = document.createElement('span');
    badge.className = 'transfer-status ' + t.status;
    badge.textContent = STATUS_TEXT[t.status] || t.status;
    side.appendChild(badge);
    if (t.status === 'queued') {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'link-button';
        cancel.textContent = 'Cancel';
        cancel.setAttribute('aria-label', `Cancel ${transferTitle(t)}`);
        cancel.addEventListener('click', () => cancelTransfer(t.id, cancel));
        side.appendChild(cancel);
    }
    li.append(main, side);
    return li;
}

function transferTitle(t) {
    const names = t.files.map((f) => f.name).filter((n) => n !== 'message.txt');
    const hasText = names.length < t.files.length;
    if (names.length === 0) return hasText ? 'Message' : 'Transfer';
    const more = names.length > 1 ? ` +${names.length - 1} more` : '';
    return names[0] + more + (hasText ? ' and a message' : '');
}

async function cancelTransfer(id, btn) {
    btn.disabled = true;
    try {
        const res = await fetch(`/transfers/${encodeURIComponent(id)}/cancel`, { method: 'POST', credentials: 'include' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (res.status === 409) showStatus('Too late to cancel: it has already finished.', 'info');
        else if (!res.ok) showStatus("Couldn't cancel it. Try again.", 'error');
    } catch (_) {
        showStatus("Couldn't reach the server.", 'error');
    }
    loadTransfers();
}

// ─── Live status ──────────────────────────────────────────────────────────

function connectStatusEvents() {
    const es = new EventSource('/events');
    es.addEventListener('status', (e) => {
        let ev;
        try { ev = JSON.parse(e.data); } catch (_) { return; }
        if (ev.status === 'delivered') showStatus('Delivered.', 'success');
        if (ev.status === 'failed') showStatus(`Delivery failed${ev.error ? ': ' + ev.error : ''}.`, 'error');
        loadTransfers();
        loadDesktops();
    });
    // Events missed while the stream was down are caught up from the list.
    es.addEventListener('open', () => {
        loadTransfers();
        loadDesktops();
    });
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function desktopName(id) {
    const d = state.desktops.find((x) => x.id === id);
    return d ? d.name : 'your computer';
}

function showStatus(message, type) {
    statusMessage.textContent = message;
    statusMessage.className = 'status ' + type;
}

function clearStatus() {
    statusMessage.className = 'status';
    statusMessage.textContent = '';
}

function capitalize(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatAgo(iso) {
    const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (secs < 60) return 'just now';
    if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
    if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
}

function formatDuration(secs) {
    if (!secs) return 'a while';
    if (secs < 3600) return `${Math.round(secs / 60)} minutes`;
    const h = Math.round(secs / 3600);
    return h === 1 ? '1 hour' : `${h} hours`;
}

// ─── Service Worker ───────────────────────────────────────────────────────

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
        const reg = await navigator.serviceWorker.register('/sw.js');
        // Check for an update on every load rather than the browser's daily check.
        reg.update();
    } catch (err) {
        console.warn('Service Worker registration failed:', err);
    }
}
