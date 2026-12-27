// Adding a device: a QR code for a phone and a short code for a computer.

import { encodeQR } from '../vendor/qr.js';
import { $, busy, el, openDialog, setError, setText, show, updateList } from './dom.js';
import { deviceText } from './settings.js';
import { problem } from './words.js';

const QUIET = 4; // the empty edge a scanner needs, in squares
const SVG = 'http://www.w3.org/2000/svg';
const dialog = $('inviteDialog');

function drawQR(text) {
    const squares = encodeQR(text, 'raw', { ecc: 'medium', border: QUIET });
    const path = squares.flatMap((line, y) => line.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${squares.length} ${squares.length}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    const shape = document.createElementNS(SVG, 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    return svg;
}

export function createInvite({ account, introductions, compare, removeDevice }) {
    let timer;
    let drawn = null;

    async function make() {
        setError($('inviteError'), null);
        try {
            await introductions.invite();
        } catch (err) {
            setError($('inviteError'), problem(err));
        }
        render();
    }

    function render() {
        if (!dialog.open) return;
        if (account.phase !== 'ready') return dialog.close();
        const { invitation } = introductions;
        const left = invitation ? Math.ceil((invitation.until - Date.now()) / 1000) : 0;
        const joined = invitation?.joined;
        const open = Boolean(invitation) && !joined && left > 0;

        show($('inviteCode'), open);
        if (open) {
            if (drawn !== invitation.link) $('inviteQR').replaceChildren(drawQR(invitation.link));
            drawn = invitation.link;
            setText($('inviteShort'), invitation.code);
            setText($('inviteTime'), `Works once, for ${left > 90 ? `${Math.ceil(left / 60)} more minutes` : `${left} more seconds`}.`);
        }
        const waiting = account.devices.filter((d) => d.state === 'pending' && d.id !== joined);
        updateList(
            $('inviteWaiting'),
            waiting,
            (d) => d.id,
            (d) =>
                el(
                    'li',
                    { className: 'row' },
                    el('div', { className: 'row-main' }, el('p', { className: 'row-title' }), el('p', { className: 'row-text' })),
                    el(
                        'button',
                        {
                            type: 'button',
                            className: 'button small',
                            onclick: () => {
                                dialog.close();
                                compare.start(d.id);
                            },
                        },
                        'Approve',
                    ),
                ),
            (row, d) => {
                setText(row.querySelector('.row-title'), `“${d.name}” wants to join`);
                setText(row.querySelector('.row-text'), deviceText(d));
            },
        );
        setText(
            $('inviteStatus'),
            joined ? `“${account.nameOf(joined)}” was added. If that isn't yours, remove it.` : invitation && !open ? 'This code has run out.' : '',
        );
        show($('inviteRemove'), Boolean(joined));
        show($('inviteAgain'), !open && !joined);
        setText($('inviteDone'), joined ? 'Done' : 'Close');
    }

    $('inviteAgain').addEventListener('click', () => busy($('inviteAgain'), make));
    $('inviteDone').addEventListener('click', () => dialog.close());
    $('inviteRemove').addEventListener('click', () => {
        const { joined } = introductions.invitation;
        dialog.close();
        removeDevice(joined);
    });

    return {
        render,
        async start() {
            introductions.endInvitation();
            openDialog(dialog, () => {
                clearInterval(timer);
                introductions.endInvitation();
            });
            timer = setInterval(render, 1000);
            await make();
        },
    };
}
