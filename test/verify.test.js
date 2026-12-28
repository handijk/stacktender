// The verification's soak: a look at the containers that fails is not a look that found them well.
import {test} from 'node:test';
import assert from 'node:assert/strict';

import {installClock} from './helpers.js';
import {verify} from '../lib/updates/verify.js';

installClock();

const healthy = () => new Map([['web', {running: true, image: 'nginx:2', restartCount: 0}]]);
const run = (docker) =>
    verify({
        docker,
        services: ['web'],
        image: 'nginx:2',
        before: new Map(),
        deployTimeoutMs: 120_000,
        soakMs: 120_000,
        stopped: () => false,
    });

test('a soak nobody could watch is a reason, not a pass', async () => {
    let looks = 0;
    const problem = await run({
        async containers() {
            if (++looks === 1) return healthy();
            throw new Error('connect ENOENT /var/run/docker.sock');
        },
    });
    assert.match(String(problem), /the soak could not be watched \(docker API: connect ENOENT/);
    assert.ok(looks > 2, 'it kept trying for the whole soak');
});

test('one look that fails in a soak that was watched otherwise is no reason', async () => {
    let looks = 0;
    const problem = await run({
        async containers() {
            if (++looks === 2) throw new Error('timeout');
            return healthy();
        },
    });
    assert.equal(problem, null);
    assert.ok(looks > 3);
});
