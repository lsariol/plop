// Choosing one of the account's devices to send to.

import { el, setText, updateList } from './dom.js';
import { presence } from './words.js';

/** Shows devices as choices, with this one chosen. `choose` gets the ID of the one that was tapped, also when it was chosen already. */
export function renderDevices(list, devices, chosen, choose) {
    updateList(
        list,
        devices,
        (d) => d.id,
        (d) =>
            el(
                'label',
                { className: 'row destination' },
                el('input', { type: 'radio', name: list.id, value: d.id, onclick: () => choose(d.id) }),
                el('span', { className: 'row-main row-title' }),
                el('span'),
            ),
        (row, d) => {
            const [radio, name, online] = row.children;
            radio.checked = d.id === chosen;
            setText(name, d.name);
            setText(online, presence(d));
            online.className = d.online ? 'online' : 'offline';
        },
    );
}
