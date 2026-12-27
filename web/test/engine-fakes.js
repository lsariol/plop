// The real outbox, inbox and mover, without a browser: what they'd store is kept in memory or thrown away.
import { registerHooks } from 'node:module';

/** What the inbox recorded, by transfer. */
export const received = new Map();
/** The pieces that are said to be here, each with its number and hash. */
export const pieces = [];
/** What the made-up worker for files does, by operation. The rest of them answer with nothing. */
export const worker = {};

const none = async () => {};
const manifest = { v: 1, text: '', tags: [], chunk_size: 4 * 1024 * 1024, files: [{ name: 'film.bin', size: 60e6, type: '' }] };
const fakes = (globalThis.engineFakes = {
    'database.js': {
        cancels: async () => [],
        allSends: async () => [],
        saveSend: none,
        saveSendAndCancel: none,
        saveCancel: none,
        removeCancel: none,
        removeSend: none,
        clearSends: none,
        allReceived: async () => [...received.values()],
        oneReceived: async (id) => received.get(id),
        piecesHere: async () => pieces,
        removePieces: none,
        savePieces: none,
        changeReceived: async (id, change) => {
            const next = change(received.get(id));
            if (next) received.set(id, next);
            return received.get(id);
        },
    },
    'files.js': {
        FileWorker: class extends EventTarget {
            async open() {}
            async call(operation, values) {
                return worker[operation]?.(values) ?? [];
            }
            stop() {}
        },
        freeSpace: async () => Infinity,
        removeFiles: none,
    },
    'capabilities.js': { capabilities: async () => ({ receive: true }) },
    'opening.js': { openTransfer: async () => ({ manifest, manifestHash: 'A'.repeat(43), contentKey: null }) },
});

registerHooks({
    load(url, context, next) {
        const name = url.match(/\/js\/engine\/([\w-]+\.js)$/)?.[1];
        if (!fakes[name]) return next(url, context);
        const source = `export * from ${JSON.stringify(`${url}?real`)};\nexport const { ${Object.keys(fakes[name]).join(', ')} } = globalThis.engineFakes['${name}'];`;
        return { format: 'module', source, shortCircuit: true };
    },
});
globalThis.window = globalThis;
delete globalThis.BroadcastChannel; // it would keep the process alive
Object.defineProperty(navigator, 'locks', { value: { request: async (_name, options, hold = options) => hold({}) }, configurable: true });

(await import('../js/engine/api.js')).setClientName('web/test');
export const { Outbox } = await import('../js/engine/outbox.js');
export const { Inbox } = await import('../js/engine/inbox.js');
export const { Mover } = await import('../js/engine/mover.js');
export const { Unfit } = await import('../js/engine/opening.js');
