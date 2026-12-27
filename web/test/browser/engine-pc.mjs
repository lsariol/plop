// The desktop app's own engine, where its program is in .dev/browser/bin as `device` (its example of that name, built for Linux).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import * as h from './harness.mjs';
import { until } from './receive.mjs';

const PROGRAM = '/bin-under-test/device';
export const hasEngine = fs.existsSync(PROGRAM);
const running = new Set();

/** A PC of a new account, that runs the desktop app's engine. */
export async function enginePC(name = 'Desk PC') {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-'));
    const program = spawn(PROGRAM, [folder], { stdio: ['pipe', 'pipe', fs.openSync('/tmp/engine.log', 'a')] });
    const pc = { program, folder, username: `engine${Date.now().toString(36)}` };
    running.add(pc);
    const answers = [];
    createInterface(program.stdout).on('line', (text) => answers.shift().ok(JSON.parse(text)));
    program.on('exit', () =>
        answers.splice(0).forEach(({ no }) => no(new Error(`the PC's program ended: ${fs.readFileSync('/tmp/engine.log', 'utf8').slice(-1000)}`))),
    );
    const ask = (order) =>
        new Promise((ok, no) => {
            answers.push({ ok, no });
            program.stdin.write(`${JSON.stringify(order)}\n`);
        });
    const run = async (command) => {
        const { reply, problem } = await ask({ run: command });
        if (problem) throw new Error(`the PC: ${problem.message}`);
        return reply;
    };
    const look = async () => (await ask('snapshot')).snapshot;
    /** The newest transfer with a file of this name. */
    const transfer = async (file) => (await look()).transfers.find(({ files }) => files.some((f) => f.name === file));
    /** Waits until a transfer is as wanted. */
    const sees = async (file, what, isSo, patience = 4 * h.PATIENCE) => {
        let last;
        await until(
            `the PC's ${file} to be ${what}`,
            async () => {
                last = await transfer(file);
                return last && isSo(last);
            },
            patience,
        ).catch((err) => {
            throw new Error(`${err.message}; it is ${JSON.stringify(last)}`);
        });
        return last;
    };
    Object.assign(pc, { run, look, transfer, sees });
    await run({ register: { server: h.ORIGIN, invite: h.inviteCode(), username: pc.username, password: 'correct horse battery', device_name: name } });
    await until('the PC to be connected', async () => (await look()).connection === 'online');
    pc.do = async (what) => {
        if (what !== 'invite') throw new Error(`the PC can't ${what}`);
        await run('invite');
        return { link: await until('an invite', async () => (await look()).invite?.link) };
    };
    pc.idOf = async (device) => (await look()).devices.find((d) => d.name.startsWith(device) && d.trusted).id;
    pc.send = async (to, { file }, text = null) => (await run({ send: { to, text, tags: [], files: [file] } })).sending;
    return pc;
}

/** Ends the PCs that are still running, and what they stored. */
export async function endAll() {
    for (const { program, folder } of running) {
        const gone = new Promise((ok) => {
            program.once('exit', ok);
        });
        if (program.exitCode === null && program.signalCode === null) {
            program.kill('SIGKILL');
            await gone;
        }
        fs.rmSync(folder, { recursive: true, force: true });
    }
    running.clear();
}

export const hashOf = async (file) => {
    const hash = createHash('sha256');
    for await (const part of fs.createReadStream(file)) hash.update(part);
    return hash.digest('hex');
};
