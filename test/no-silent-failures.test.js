// What may answer "nothing there", and what may not: a file that is absent is an answer, a file that
// cannot be read is a failure someone hears of.
import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {FileStore} from '../lib/ports/store.js';
import {composeProjectName} from '../lib/deploy.js';
import {diskOf} from '../lib/ports/docker.js';
import {readHost} from '../lib/updates/host.js';
import {readJson, removeFile, settled, tolerate} from '../lib/updates/refs.js';
import {UPDATES_CONFIG, fakeBackups, fakeBus, fakeDocker, fakeRepo, fakeStore, tempDir} from './helpers.js';
import {mergeConfig} from '../lib/config.js';
import {Updates} from '../lib/updates/engine.js';

describe('absent or failed', () => {
    test('tolerate: an absence passes, a failure is said, or thrown when nobody listens', () => {
        const said = [];
        const absent = Object.assign(new Error('no such file'), {code: 'ENOENT'});
        tolerate(absent, 'reading x', (l) => said.push(l));
        tolerate(absent, 'reading x');
        assert.deepEqual(said, []);
        tolerate(new Error('permission denied'), 'reading x', (l) => said.push(l));
        assert.deepEqual(said, ['reading x: permission denied; carrying on without it']);
        assert.throws(() => tolerate(new Error('permission denied'), 'reading x'), /reading x: permission denied/);
    });

    test('a JSON file: null when absent, a line when it is there and not JSON', () => {
        const dir = tempDir('refs');
        const file = path.join(dir, 'journal.json');
        const said = [];
        assert.equal(
            readJson(fs, file, (l) => said.push(l)),
            null,
        );
        assert.deepEqual(said, []);
        fs.writeFileSync(file, '{"item": ');
        assert.equal(
            readJson(fs, file, (l) => said.push(l)),
            null,
        );
        assert.equal(said.length, 1);
        assert.match(said[0], /reading .*journal\.json: .*; carrying on without it/);
        assert.throws(() => readJson(fs, file), /reading .*journal\.json/);
        fs.writeFileSync(file, '{"item": 1}');
        assert.deepEqual(readJson(fs, file), {item: 1});
    });

    test('removing a file: nothing when it is gone already, a line when it cannot be removed', () => {
        const dir = tempDir('refs-remove');
        const said = [];
        removeFile(fs, path.join(dir, 'gone'), (l) => said.push(l));
        assert.deepEqual(said, []);
        fs.mkdirSync(path.join(dir, 'a-directory'));
        removeFile(fs, path.join(dir, 'a-directory'), (l) => said.push(l));
        assert.equal(said.length, 1);
        assert.match(said[0], /removing .*a-directory/);
        assert.throws(() => removeFile(fs, path.join(dir, 'a-directory')), /removing .*a-directory/);
    });

    test('the store: null for a key never stored, a failure for a file that is not JSON', async () => {
        const store = new FileStore(tempDir('store'));
        assert.equal(await store.get('history'), null);
        await store.set('history', [1, 2]);
        assert.deepEqual(await store.get('history'), [1, 2]);
        fs.writeFileSync(store.file('history'), '[1, 2');
        await assert.rejects(store.get('history'), /reading .*history\.json/);
        await store.set('history', null);
        await store.set('history', null);
        assert.equal(await store.get('history'), null);
    });

    test("the host's files and the disk: absent is null, unreadable is said", () => {
        const dir = tempDir('host-unreadable');
        const said = [];
        assert.equal(readHost(dir, (l) => said.push(l)).summary, null);
        assert.equal(
            diskOf(path.join(dir, 'nope'), (l) => said.push(l)),
            null,
        );
        assert.deepEqual(said, []);
        fs.mkdirSync(path.join(dir, 'running'));
        assert.equal(readHost(dir, (l) => said.push(l)).running, '');
        assert.equal(said.length, 1);
        assert.match(said[0], /reading the host's running: .*EISDIR/);
        assert.throws(() => readHost(dir), /reading the host's running/);
    });

    test('the compose project: unknown is said with the reason', async () => {
        const said = [];
        const log = (l) => said.push(l);
        assert.equal(
            await composeProjectName('/stack', log, async () => ({code: 0, output: '{"name": "house"}'})),
            'house',
        );
        assert.equal(await composeProjectName('/stack', log, async () => ({code: 1, output: 'yaml: line 3'})), null);
        assert.equal(await composeProjectName('/stack', log, async () => ({code: 0, output: 'WARN'})), null);
        assert.equal(said.length, 2);
        assert.match(said[0], /docker compose config failed.*yaml: line 3/);
        assert.match(said[1], /did not answer in JSON/);
    });

    test('the weekly sweep that fails is an event, and is not kept as "0 images removed"', async () => {
        const bus = fakeBus();
        const store = fakeStore();
        const said = [];
        const engine = new Updates({
            cfg: mergeConfig(UPDATES_CONFIG),
            dataDir: tempDir('sweep'),
            repo: fakeRepo({}),
            docker: {
                ...fakeDocker(),
                pruneImages: async () => {
                    throw new Error('docker API 500: busy');
                },
            },
            backups: fakeBackups(),
            store,
            bus,
            scanner: {request() {}, report: () => null},
            log: (l) => said.push(l),
        });
        await engine.housekeep();
        assert.deepEqual(
            bus.ofType('housekeeping_failed').map((e) => e.reason),
            ['docker API 500: busy'],
        );
        const kept = await store.get('last_housekeeping');
        assert.equal(kept.error, 'docker API 500: busy');
        assert.equal(kept.records, undefined);
        assert.ok(said.includes('housekeeping failed: docker API 500: busy'), said.join('\n'));
    });

    test('the tail of a chain settles; the work itself keeps its failure', async () => {
        const work = Promise.reject(new Error('the deploy failed'));
        assert.equal(await settled(work), undefined);
        await assert.rejects(work, /the deploy failed/);
    });
});
