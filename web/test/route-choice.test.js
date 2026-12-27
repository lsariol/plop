// Which of two open ways a send takes, on lines of known speeds.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RouteChoice } from '../js/engine/route-choice.js';

const MB = 1e6;

/** A line on which each way has a speed of its own, looked at twice a second. */
function lineOf(server, direct) {
    const line = { choice: new RouteChoice(), speeds: { server, direct }, moved: { server: 0, direct: 0 }, isMoving: {}, left: 1e10, now: 0 };
    /** Returns for how many seconds the pieces went through the server. */
    line.run = (seconds) => {
        let byServer = 0;
        for (let i = 0; i < seconds * 2; i++) {
            const { way } = line.choice;
            line.now += 500;
            line.moved[way] += line.speeds[way] / 2;
            line.choice.look(line, line.now);
            if (way === 'server') byServer += 0.5;
        }
        return byServer;
    };
    return line;
}

test('a fast direct connection takes over and stays', () => {
    const line = lineOf(5 * MB, 40 * MB);
    assert.equal(line.run(10), 10);
    line.choice.directOpened();
    assert.equal(line.run(60), 0);
    assert.equal(line.choice.gaveUpDirect, false);
});

test('one slower than the server is given up', () => {
    const line = lineOf(5 * MB, MB);
    line.run(10);
    line.choice.directOpened();
    line.run(6);
    assert.equal(line.choice.way, 'server');
    assert.equal(line.choice.gaveUpDirect, true);
    line.choice.directClosed();
    assert.equal(line.choice.gaveUpDirect, false);
    assert.equal(line.run(60), 60);
});

test('a slow one is compared once with a server of unknown speed', () => {
    for (const [server, stays] of [
        [MB, true],
        [2.5 * MB, true],
        [4 * MB, false],
    ]) {
        const line = lineOf(server, 2 * MB);
        line.choice.directOpened();
        const time = line.run(60);
        assert.equal(line.choice.way, stays ? 'direct' : 'server', `${server}`);
        assert.equal(line.choice.gaveUpDirect, !stays, `${server}`);
        assert.ok(!stays || (time >= 4 && time <= 6), `${server}: ${time}`);
    }
});

test('one that becomes slow is given up', () => {
    const line = lineOf(5 * MB, 40 * MB);
    line.run(10);
    line.choice.directOpened();
    line.run(10);
    line.speeds.direct = 0;
    line.run(10);
    assert.equal(line.choice.gaveUpDirect, true);
});

test('what was known of the server a while ago is found out again', () => {
    const line = lineOf(5 * MB, 40 * MB);
    line.run(10);
    line.choice.directOpened();
    line.run(200);
    Object.assign(line.speeds, { server: MB, direct: 2 * MB });
    const time = line.run(60);
    assert.ok(time >= 4 && time <= 6, `${time}`);
    assert.equal(line.choice.way, 'direct');
});

test('little is left to the direct connection', () => {
    const line = lineOf(5 * MB, 2 * MB);
    line.left = 30 * MB;
    line.choice.directOpened();
    assert.equal(line.run(60), 0);
});

test('a server that fails is never faster', () => {
    const line = lineOf(5 * MB, 2 * MB);
    line.choice.directOpened();
    line.run(6);
    assert.equal(line.choice.way, 'server', "it's tried out");
    assert.equal(line.choice.gaveUpDirect, false);
    line.choice.serverFailed();
    assert.equal(line.run(600), 0);
    line.choice.serverIsBack();
    assert.ok(line.run(30) > 0);
});

test('what still goes the other way is not measured', () => {
    const line = lineOf(5 * MB, 40 * MB);
    line.run(10);
    line.choice.directOpened();
    line.speeds.direct = 0.1 * MB;
    line.isMoving.server = true;
    assert.equal(line.run(30), 0);
    line.isMoving.server = false;
    line.run(6);
    assert.equal(line.choice.gaveUpDirect, true);
});
