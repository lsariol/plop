document.addEventListener('DOMContentLoaded', () => {
    loadDesktops();
    fillUsername();
    document.getElementById('pairBtn').addEventListener('click', generatePairingCode);
    document.getElementById('logoutBtn').addEventListener('click', doLogout);
    document.getElementById('changePasswordForm').addEventListener('submit', (e) => { e.preventDefault(); doChangePassword(); });
    document.getElementById('deleteAccountBtn').addEventListener('click', showDeleteConfirm);
    document.getElementById('deleteCancelBtn').addEventListener('click', hideDeleteConfirm);
    document.getElementById('deleteAccountConfirm').addEventListener('submit', (e) => { e.preventDefault(); doDeleteAccount(); });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') loadDesktops();
    });
});

// fillUsername tells password managers whose password the forms hold.
async function fillUsername() {
    try {
        const res = await fetch('/session', { credentials: 'include' });
        if (!res.ok) return;
        const { username } = await res.json();
        document.querySelectorAll('.account-username').forEach((el) => { el.value = username || ''; });
    } catch (_) { /* only a hint for password managers */ }
}

// ─── Paired Desktops ──────────────────────────────────────────────────────

async function loadDesktops() {
    const list = document.getElementById('desktopList');
    try {
        const res = await fetch('/desktops', { credentials: 'include' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (!res.ok) throw new Error(`Server error: ${res.status}`);

        const desktops = await res.json();
        if (desktops.length === 0) {
            list.innerHTML = '<p class="helper-text" style="text-align:left;">No desktops paired yet.</p>';
            return;
        }

        list.innerHTML = '';
        desktops.forEach(d => list.appendChild(buildDesktopRow(d)));
    } catch (err) {
        list.innerHTML = '<p class="helper-text" style="text-align:left; color:var(--error);">Failed to load desktops.</p>';
    }
}

function buildDesktopRow(desktop) {
    const row = document.createElement('div');
    row.id = 'desktop-' + desktop.id;
    row.className = 'desktop-row';

    const info = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'desktop-name';
    name.textContent = desktop.name;
    if (desktop.is_default) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'DEFAULT';
        name.appendChild(badge);
    }
    const detail = document.createElement('div');
    detail.className = 'helper-text';
    detail.style.textAlign = 'left';
    const seen = desktop.online ? 'online now'
        : desktop.last_seen_at ? 'last seen ' + formatRelativeDate(desktop.last_seen_at) : 'not connected yet';
    detail.textContent = 'Paired ' + formatRelativeDate(desktop.created_at) + ' · ' + seen;
    info.append(name, detail);

    const actions = document.createElement('div');
    actions.className = 'desktop-actions';
    if (!desktop.is_default) {
        const makeDefault = document.createElement('button');
        makeDefault.type = 'button';
        makeDefault.className = 'btn btn-outline btn-small';
        makeDefault.textContent = 'Make default';
        makeDefault.setAttribute('aria-label', 'Make ' + desktop.name + ' the default');
        makeDefault.addEventListener('click', () => setDefaultDesktop(desktop.id, makeDefault));
        actions.appendChild(makeDefault);
    }
    const revokeBtn = document.createElement('button');
    revokeBtn.type = 'button';
    revokeBtn.className = 'btn btn-outline btn-small';
    revokeBtn.style.cssText = 'color: var(--error); border-color: var(--error);';
    revokeBtn.textContent = 'Revoke';
    revokeBtn.setAttribute('aria-label', 'Revoke ' + desktop.name);
    revokeBtn.addEventListener('click', () => revokeDesktop(desktop, revokeBtn));
    actions.appendChild(revokeBtn);

    row.append(info, actions);
    return row;
}

async function setDefaultDesktop(id, btn) {
    btn.disabled = true;
    try {
        const res = await fetch('/desktops/' + encodeURIComponent(id) + '/default', { method: 'PUT', credentials: 'include' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (!res.ok) throw new Error(`Server error: ${res.status}`);
    } catch (err) {
        btn.disabled = false;
        return;
    }
    loadDesktops();
}

async function revokeDesktop(desktop, btn) {
    if (!confirm(`Revoke ${desktop.name}? It stops receiving at once, and anything still waiting for it is canceled.`)) {
        return;
    }
    btn.disabled = true;
    btn.textContent = 'Revoking…';
    try {
        const res = await fetch('/desktops/' + encodeURIComponent(desktop.id), {
            method: 'DELETE',
            credentials: 'include',
        });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (!res.ok) throw new Error(`Server error: ${res.status}`);
        loadDesktops();
    } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Revoke';
        const errMsg = document.createElement('span');
        errMsg.style.cssText = 'margin-left:0.5rem;font-size:0.8rem;color:var(--error);';
        errMsg.textContent = 'Failed — try again';
        btn.parentNode.appendChild(errMsg);
        setTimeout(() => errMsg.remove(), 3000);
    }
}

// ─── Sign Out ─────────────────────────────────────────────────────────────

async function doLogout() {
    const btn = document.getElementById('logoutBtn');
    btn.disabled = true;
    btn.textContent = 'Signing out…';

    try {
        const res = await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
        if (res.ok) {
            window.location.href = '/';
            return;
        }
        throw new Error(`Server error: ${res.status}`);
    } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Sign Out';
    }
}

// ─── Change Password ──────────────────────────────────────────────────────

async function doChangePassword() {
    const btn = document.getElementById('changePasswordBtn');
    const current = document.getElementById('currentPassword').value;
    const next = document.getElementById('newPassword').value;
    const statusEl = document.getElementById('passwordStatus');

    if (!current || !next) {
        showStatus(statusEl, 'Both fields are required.', 'error');
        return;
    }
    if (next.length < 8) {
        showStatus(statusEl, 'New password must be at least 8 characters.', 'error');
        return;
    }

    btn.disabled = true;
    btn.textContent = 'Saving…';
    clearStatus(statusEl);

    try {
        const res = await fetch('/auth/password', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current_password: current, new_password: next }),
        });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (res.status === 403) { showStatus(statusEl, 'Current password is incorrect.', 'error'); return; }
        if (res.status === 429) { showStatus(statusEl, 'Too many attempts. Wait a minute and try again.', 'error'); return; }
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            showStatus(statusEl, data.error || 'Failed to change password — try again.', 'error');
            return;
        }
        document.getElementById('currentPassword').value = '';
        document.getElementById('newPassword').value = '';
        showStatus(statusEl, 'Password changed. Your other devices are signed out.', 'success');
    } catch (err) {
        showStatus(statusEl, 'Failed to change password — try again.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Change Password';
    }
}

// ─── Delete Account ───────────────────────────────────────────────────────

function showDeleteConfirm() {
    document.getElementById('deleteAccountInitial').style.display = 'none';
    document.getElementById('deleteAccountConfirm').style.display = 'block';
    document.getElementById('deletePassword').focus();
}

function hideDeleteConfirm() {
    document.getElementById('deleteAccountConfirm').style.display = 'none';
    document.getElementById('deleteAccountInitial').style.display = 'block';
    document.getElementById('deletePassword').value = '';
    clearStatus(document.getElementById('deleteStatus'));
}

async function doDeleteAccount() {
    const btn = document.getElementById('deleteConfirmBtn');
    const password = document.getElementById('deletePassword').value;
    const statusEl = document.getElementById('deleteStatus');

    if (!password) {
        showStatus(statusEl, 'Please enter your password.', 'error');
        return;
    }

    btn.disabled = true;
    btn.textContent = 'Deleting…';
    clearStatus(statusEl);

    try {
        const res = await fetch('/auth/account', {
            method: 'DELETE',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password }),
        });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (res.status === 403) { showStatus(statusEl, 'Incorrect password.', 'error'); return; }
        if (res.status === 429) { showStatus(statusEl, 'Too many attempts. Wait a minute and try again.', 'error'); return; }
        if (!res.ok) throw new Error(`Server error: ${res.status}`);
        window.location.href = '/';
        return;
    } catch (err) {
        showStatus(statusEl, 'Failed to delete account — try again.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Yes, delete my account';
    }
}

// ─── Status helpers ───────────────────────────────────────────────────────

function showStatus(el, message, type) {
    el.textContent = message;
    el.className = 'status ' + type;
}

function clearStatus(el) {
    el.textContent = '';
    el.className = 'status';
}

function formatRelativeDate(iso) {
    const d = new Date(iso);
    const diff = Date.now() - d.getTime();
    const days = Math.floor(diff / 86400000);
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 30) return days + ' days ago';
    return d.toLocaleDateString();
}

// ─── Pair New Desktop ─────────────────────────────────────────────────────

let pairCountdownInterval = null;

async function generatePairingCode() {
    const btn = document.getElementById('pairBtn');
    btn.disabled = true;
    btn.textContent = 'Generating…';

    try {
        const res = await fetch('/pairing-code', { method: 'POST', credentials: 'include' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (!res.ok) throw new Error(`Server error: ${res.status}`);

        const { code, expires_in } = await res.json();

        document.getElementById('pairCode').textContent = code.slice(0, 4) + ' ' + code.slice(4);
        document.getElementById('pairResult').style.display = 'block';
        btn.textContent = 'Generate New Code';

        if (pairCountdownInterval) clearInterval(pairCountdownInterval);
        let remaining = expires_in;
        const countdown = document.getElementById('pairCountdown');
        const tick = () => {
            if (remaining <= 0) {
                clearInterval(pairCountdownInterval);
                document.getElementById('pairCode').textContent = '— expired —';
                countdown.textContent = 'Generate a new code to pair another desktop.';
                return;
            }
            const m = Math.floor(remaining / 60);
            const s = remaining % 60;
            countdown.textContent = `Expires in ${m}:${String(s).padStart(2, '0')}`;
            remaining--;
        };
        tick();
        pairCountdownInterval = setInterval(tick, 1000);
    } catch (err) {
        btn.textContent = 'Generate Pairing Code';
    } finally {
        btn.disabled = false;
    }
}
