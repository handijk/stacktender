/**
 * The deploy: what makes a commit what runs. Given the previous and the new commit it works out
 * what changed, builds the services whose context changed, runs the test gate, takes a copy of
 * every service that keeps data and is about to run another image, brings the stack up, checks
 * that stacktender's own service came back when it was rebuilt, prunes what Docker no longer
 * uses, and records the last commit that went through so a refused deploy is retried from there.
 *
 * `docker compose` runs in the stack directory as the host sees it: the stack directory is
 * bind-mounted at its own host path, so the relative bind mounts in the compose file resolve.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parse as parseYaml} from 'yaml';
import {dockerRun} from './scanner.js';
import {errMsg, isAbsent, settled} from './updates/refs.js';

/** What the build cache may keep after a deploy. */
const BUILD_CACHE_MAX_BYTES = 8e9;
const gb = (bytes) => Math.round(bytes / 1e8) / 10;

const COMPOSE_FILES = ['docker-compose.yaml', 'docker-compose.yml', 'compose.yaml', 'compose.yml'];
/** stacktender's own configuration: read at its start, so a change to it is applied by recreating it. */
const CONFIG_FILE = 'stacktender.yaml';
const ZERO = '0000000000000000000000000000000000000000';

/** Which services' build contexts the changed files fall into (longest prefix wins). */
export function classify(changed, contexts, {reloadPaths = []} = {}) {
    const build = new Set();
    let composeChanged = false;
    const reload = new Set();
    for (const file of changed) {
        if (COMPOSE_FILES.includes(file)) {
            composeChanged = true;
            continue;
        }
        const r = reloadPaths.find((p) => file.startsWith(p));
        if (r) {
            reload.add(r);
            continue;
        }
        let best = null;
        let bestLen = 0;
        for (const [svc, ctx] of Object.entries(contexts)) {
            const prefix = ctx === '.' ? '' : `${ctx}/`;
            if (prefix && file.startsWith(prefix) && prefix.length > bestLen) {
                best = svc;
                bestLen = prefix.length;
            }
        }
        if (best) build.add(best);
    }
    return {build: [...build].sort(), composeChanged, reload: [...reload]};
}

/** Services whose image reference differs between two compose documents. */
export function imageChanges(oldDoc, newDoc) {
    const out = [];
    const oldServices = oldDoc?.services ?? {};
    for (const [svc, d] of Object.entries(newDoc?.services ?? {})) {
        const o = oldServices[svc];
        if (o?.image && d.image && o.image !== d.image) out.push(svc);
    }
    return out.sort();
}

export class Deploy {
    /**
     * @param {object} a
     * @param {string} a.stackDir
     * @param {string} a.dataDir
     * @param {import('./ports/repo.js').GitRepo} a.repo
     * @param {import('./backups/engine.js').Backups} a.backups
     * @param {object} a.docker port (container(name))
     * @param {object} a.bus view for the source "deploy"
     * @param {object} a.cfg the deploy section plus {selfService, tz}
     * @param {(msg: string) => void} [a.log]
     * @param {(args: string[], opts?: object) => Promise<{code: number, output: string}>} [a.run] `docker <args>`
     * @param {(cmd: string) => Promise<{code: number, output: string}>} [a.shell] for the test gate and reload commands
     * @param {string} [a.socketPath] the Docker socket, at the same path on the host: the helper that recreates stacktender mounts it
     */
    constructor({
        stackDir,
        dataDir,
        repo,
        backups,
        docker,
        bus,
        cfg,
        log = () => {},
        run,
        shell,
        socketPath = '/var/run/docker.sock',
    }) {
        this.stackDir = stackDir;
        this.socketPath = socketPath;
        this.dataDir = dataDir;
        this.repo = repo;
        this.backups = backups;
        this.docker = docker;
        this.bus = bus;
        this.cfg = cfg;
        this.log = log;
        this.run = run ?? ((args) => dockerRun(args, {cwd: stackDir}));
        this.shell = shell ?? ((cmd) => dockerRun(['compose', 'version']).then(() => shellRun(cmd, stackDir)));
        this.chain = Promise.resolve();
        this.runs = [];
        this.selfRecreateDelayMs = 3000;
        this.backupsWaitMs = 5000;
        this.reloadTries = 6;
        this.reloadRetryMs = 10_000;
        this.markerFile = path.join(dataDir, 'last-deployed-sha');
        this.rollbackFile = path.join(dataDir, 'deploy-rollback.json');
    }

    get lastDeployed() {
        try {
            return fs.readFileSync(this.markerFile, 'utf-8').trim() || null;
        } catch (err) {
            if (isAbsent(err)) return null;
            throw new Error(`reading ${this.markerFile}: ${errMsg(err)}`);
        }
    }

    /** One deploy at a time. Returns {ok, output, id}. */
    deploy(oldSha, newSha, {reason = ''} = {}) {
        const p = this.chain.then(() => this.execute(oldSha, newSha, reason));
        this.chain = settled(p);
        return p;
    }

    async compose(args) {
        return this.run(['compose', ...args]);
    }

    async composeUp(args = []) {
        let r = await this.compose(['up', '-d', ...args]);
        if (r.code === 0) return r;
        this.log('docker compose up failed; retrying once in 10 s');
        await new Promise((res) => setTimeout(res, 10_000));
        r = await this.compose(['up', '-d', ...args]);
        return r;
    }

    async execute(oldSha, newSha, reason) {
        const lines = [];
        const say = (l) => {
            lines.push(l);
            this.log(`deploy: ${l}`);
        };
        const run = {
            id: `deploy-${Date.now().toString(36)}`,
            old: oldSha,
            new: newSha,
            reason,
            startedAt: new Date().toISOString(),
            lines,
            ok: null,
        };
        this.runs = [...this.runs, run].slice(-20);
        const since = run.startedAt;
        const subject = await this.repo.subject(newSha).catch((err) => {
            this.log(`deploy: no subject for ${newSha.slice(0, 8)} (${errMsg(err)})`);
            return '';
        });
        await this.bus.maintenance(true, {
            what: `deploy ${newSha.slice(0, 8)}${subject ? `: ${subject}` : ''}`,
            since,
            phase: 'preparing',
        });
        let stopped = [];
        let ok = false;
        let recreateSelf = null;
        try {
            say(
                `${String(oldSha ?? '').slice(0, 8) || '(none)'}..${newSha.slice(0, 8)}${subject ? `: ${subject}` : ''}`,
            );
            for (const d of dataDirs(await this.repo.read(composeFile(this.stackDir))))
                fs.mkdirSync(path.join(this.stackDir, d), {recursive: true});
            const valid = await this.compose(['config', '--quiet']);
            if (valid.code !== 0)
                throw new Error(
                    `the compose file at ${newSha.slice(0, 8)} is invalid: ${valid.output.trim().slice(0, 300)}`,
                );

            if (!oldSha || oldSha === ZERO) {
                say('first deploy: everything');
                const r = await this.composeUp(['--build']);
                if (r.code !== 0) throw new Error(`docker compose up failed: ${r.output.trim().slice(-300)}`);
                fs.writeFileSync(this.markerFile, newSha);
                ok = true;
                return {ok: true, output: lines.join('\n'), id: run.id};
            }
            // A refused deploy leaves the repository ahead of what runs: the diff starts at the last one that went through.
            const last = this.lastDeployed;
            if (
                last &&
                last !== oldSha &&
                (await this.repo.exists(last)) &&
                (await this.repo.isAncestor(last, oldSha))
            ) {
                say(`the last deploy that went through was ${last.slice(0, 8)}; taking the changes since then`);
                oldSha = last;
            }
            const changed = await this.repo.changedFiles(oldSha, newSha);
            if (changed.length === 0) {
                say('no file changes; nothing to do');
                fs.writeFileSync(this.markerFile, newSha);
                ok = true;
                return {ok: true, output: lines.join('\n'), id: run.id};
            }
            const config = await this.compose(['config', '--format', 'json']);
            if (config.code !== 0) throw new Error(`docker compose config failed: ${config.output.trim().slice(-300)}`);
            const newDoc = JSON.parse(config.output);
            const contexts = {};
            for (const [svc, d] of Object.entries(newDoc.services ?? {})) {
                const b = d.build;
                if (!b) continue;
                const ctx = typeof b === 'string' ? b : b.context;
                if (ctx) contexts[svc] = relContext(ctx, this.stackDir);
            }
            const reloadPaths = (this.cfg.reload ?? []).flatMap((r) => r.paths ?? []);
            const plan = classify(changed, contexts, {reloadPaths});
            const self = this.cfg.selfService;
            // The compose file as it was: what changed image, and whether stacktender's own definition moved.
            let oldDoc = null;
            if (plan.composeChanged) {
                const oldText = await this.repo.show(oldSha, composeFile(this.stackDir));
                if (oldText) {
                    const tmp = path.join(os.tmpdir(), `stacktender-old-compose-${Date.now()}.yaml`);
                    fs.writeFileSync(tmp, oldText);
                    const oldConfig = await this.compose([
                        '--project-directory',
                        this.stackDir,
                        '-f',
                        tmp,
                        'config',
                        '--format',
                        'json',
                    ]);
                    fs.unlinkSync(tmp);
                    oldDoc = oldConfig.code === 0 ? JSON.parse(oldConfig.output) : parseYaml(oldText);
                }
            }
            const allServices = Object.keys(newDoc.services ?? {});
            say(
                `plan: build=[${plan.build.join(' ')}] compose=${plan.composeChanged} reload=[${plan.reload.join(' ')}]`,
            );
            await this.bus.maintenance(true, {
                what: `deploy ${newSha.slice(0, 8)}`,
                since,
                phase: 'applying',
                build: plan.build,
                compose: plan.composeChanged,
            });

            // 1. Build before anything touches what runs; a build that fails changes nothing. A build that
            //    reproduces the image the service already runs (a change in its context the Dockerfile does
            //    not copy, a test file for instance) changes nothing either: no copy, no recreate for it.
            let built = plan.build;
            if (plan.build.length > 0) {
                say(`docker compose build ${plan.build.join(' ')}`);
                const b = await this.compose(['build', ...plan.build]);
                if (b.code !== 0) throw new Error(`build failed: ${b.output.trim().slice(-400)}`);
                const same = [];
                for (const svc of plan.build) if (await this.runsBuiltImage(svc, newDoc)) same.push(svc);
                if (same.length > 0) {
                    say(`same image after the build: ${same.join(', ')} (nothing the Dockerfile copies changed)`);
                    built = plan.build.filter((s) => !same.includes(s));
                }
            }
            const configChanged = changed.includes(CONFIG_FILE);
            const selfChanged =
                built.includes(self) ||
                configChanged ||
                (oldDoc !== null &&
                    JSON.stringify(oldDoc.services?.[self] ?? null) !==
                        JSON.stringify(newDoc.services?.[self] ?? null));

            // 1b. The test gate: a failing suite fails the deploy here, before anything runs the change.
            const gate = typeof this.cfg.test === 'string' ? {command: this.cfg.test} : this.cfg.test;
            const gateDue =
                gate?.command &&
                (gate.paths?.length
                    ? changed.some((f) => gate.paths.some((p) => f.startsWith(p)))
                    : plan.build.length > 0 || plan.reload.length > 0);
            if (gateDue) {
                say(`test gate: ${gate.command}`);
                const t = await this.shell(gate.command);
                if (t.code !== 0) {
                    for (const l of t.output.trim().split('\n').slice(-30)) say(`  test: ${l}`);
                    throw new Error(`the tests fail at ${newSha.slice(0, 8)}; nothing is reloaded or recreated`);
                }
                for (const l of t.output.trim().split('\n').slice(-5)) say(`  test: ${l}`);
            }

            // 2a. A backup run in progress (the nightly) holds a set stopped for the seconds its copy takes and
            //     answers busy to a copy request: nothing here touches a container until it is over.
            for (let waited = 0; this.backups.current && waited < 30 * 60_000; waited += this.backupsWaitMs) {
                if (waited === 0) say(`a backup run is in progress (${this.backups.current.kind}); waiting for it`);
                await new Promise((res) => setTimeout(res, this.backupsWaitMs));
            }
            if (this.backups.current)
                throw new Error('a backup run has been in progress for half an hour; nothing is recreated under it');

            // 2b. A copy of every service that keeps data and is about to run another image.
            if (plan.composeChanged || built.length > 0) {
                let candidates = new Set(built);
                if (oldDoc) for (const s of imageChanges(oldDoc, newDoc)) candidates.add(s);
                candidates = [...candidates].sort();
                if (candidates.length > 0) {
                    const info = this.backups.setsInfo();
                    const toCopy = candidates.filter((s) => info.by_service[s]);
                    if (toCopy.length > 0) {
                        for (let tries = 0; !this.backups.setsInfo().ready && tries < 12; tries++)
                            await new Promise((res) => setTimeout(res, 5000));
                        if (!this.backups.setsInfo().ready)
                            throw new Error(
                                `${toCopy.join(', ')} keep data and get a new image, but the restic runner is not ready: no copy, no deploy`,
                            );
                        say(`backup of ${toCopy.join(', ')} before their image changes`);
                        await this.bus.maintenance(true, {
                            what: `deploy ${newSha.slice(0, 8)}`,
                            since,
                            phase: 'backup',
                            services: toCopy,
                        });
                        const job = this.backups.snapshot({services: toCopy, tag: `deploy:${newSha}`, start: false});
                        const result = await this.waitJob(job.job, 20 * 60_000);
                        if (!result.ok) throw new Error(`the backup failed: ${result.error}`);
                        stopped = result.stopped ?? [];
                        say(`backup done (job ${job.job}); stopped for the switch: ${stopped.join(', ') || 'nothing'}`);
                    }
                }
            }

            // 3. Apply. When the compose file changed, everything: compose only re-evaluates what it is told about.
            // Never stacktender itself in the middle of its own deploy: it is recreated after the answer went out.
            const others = (list) => list.filter((svc) => svc !== self);
            if (plan.composeChanged) {
                say(
                    'docker compose up -d --remove-orphans (the compose file changed: all services; a service no longer in it goes)',
                );
                const r = await this.composeUp(['--remove-orphans', ...others(allServices)]);
                if (r.code !== 0) throw new Error(`docker compose up failed: ${r.output.trim().slice(-300)}`);
            } else if (others(built).length > 0) {
                say(`docker compose up -d ${others(built).join(' ')}`);
                const r = await this.composeUp(others(built));
                if (r.code !== 0) throw new Error(`docker compose up failed: ${r.output.trim().slice(-300)}`);
            }
            if (selfChanged) {
                say(
                    `${self}'s own ${configChanged && !built.includes(self) ? 'configuration' : 'definition'} changed: it is recreated once this deploy has answered`,
                );
                recreateSelf = {force: configChanged};
            }
            // What the backup stopped and compose did not start again. One that stays down fails the deploy.
            for (const name of stopped) await this.docker.start(name);
            stopped = [];

            // 4. Files applied by a command instead of a rebuild (bind-mounted code with a reload endpoint).
            //    After the containers whose definition changed were recreated, never before: new code must not
            //    run in a container that still lacks the mounts or the environment the same push brought. A
            //    service that was just recreated may not answer yet: a few tries. A reload that still fails
            //    then fails the deploy: what runs is not this commit's files, and "done" would say it is.
            for (const r of this.cfg.reload ?? []) {
                if (!plan.reload.some((p) => (r.paths ?? []).includes(p))) continue;
                say(`reload: ${r.command}`);
                let out = await this.shell(r.command);
                for (let tries = 1; out.code !== 0 && tries < this.reloadTries; tries++) {
                    await new Promise((res) => setTimeout(res, this.reloadRetryMs));
                    out = await this.shell(r.command);
                }
                if (out.code !== 0) {
                    for (const l of out.output.trim().split('\n').slice(-10)) say(`  reload: ${l.slice(-1000)}`);
                    throw new Error(
                        `the reload failed after ${this.reloadTries} tries; what it applies is not what runs`,
                    );
                }
            }

            if (plan.build.length === 0 && !plan.composeChanged && plan.reload.length === 0)
                say('no compose action needed (a change outside the stack)');

            // 5. Housekeeping: untagged images and the build cache. A failure here leaves the deploy done, and is said.
            await this.housekeeping(newSha, say);
            fs.writeFileSync(this.markerFile, newSha);
            ok = true;
            say(`done: ${new Date().toISOString()}`);
            return {ok: true, output: lines.join('\n'), id: run.id};
        } catch (err) {
            say(`ERROR: ${errMsg(err)}`);
            for (const name of stopped) {
                try {
                    await this.docker.start(name);
                } catch (e) {
                    say(`ERROR: ${name} was stopped for the backup and is still down: ${errMsg(e)}`);
                }
            }
            await this.bus.event('deploy_failed', {sha: newSha, reason: errMsg(err)});
            return {ok: false, output: lines.join('\n'), id: run.id};
        } finally {
            run.ok = ok;
            run.endedAt = new Date().toISOString();
            await this.bus.maintenance(false, {
                what: `deploy ${newSha.slice(0, 8)}`,
                since,
                result: ok ? 'done' : 'failed',
            });
            // Only now, with the deploy's work behind it: a timer started earlier ran out during a long reload
            // (2026-10-12: a reload that itself waited on a deploy), and the recreate killed this deploy before
            // its answer.
            if (recreateSelf) this.recreateSelfLater(this.cfg.selfService, recreateSelf);
        }
    }

    /**
     * Untagged images and the build cache above its limit go. The deploy's output says what went; a
     * part that failed is said there, in the log and as an event, and the other part still runs.
     */
    async housekeeping(sha, say) {
        const failed = [];
        const part = async (what, work) => {
            try {
                return await work();
            } catch (err) {
                failed.push(`${what}: ${errMsg(err)}`);
                return null;
            }
        };
        const images = await part('untagged images', () => this.docker.pruneDangling());
        const cache = await part('the build cache', () => this.docker.pruneBuildCache(BUILD_CACHE_MAX_BYTES));
        const went = [
            images ? `${images.records} record(s) of untagged images` : null,
            cache ? `${cache.records} build cache record(s)` : null,
        ].filter(Boolean);
        if (went.length > 0)
            say(
                `housekeeping: removed ${went.join(' and ')}, ${gb((images?.bytes ?? 0) + (cache?.bytes ?? 0))} GB freed`,
            );
        if (failed.length === 0) return;
        const reason = failed.join('; ');
        say(`WARNING: housekeeping failed (the deploy itself is done): ${reason}`);
        await this.bus.event('housekeeping_failed', {sha, reason});
    }

    /** Whether the service's container runs the very image its tag points at (after a build: nothing changed). */
    async runsBuiltImage(svc, doc) {
        const ref = doc.services?.[svc]?.image ?? (doc.name ? `${doc.name}-${svc}` : null);
        if (!ref) return false;
        try {
            const r = await this.run(['image', 'inspect', ref, '--format', '{{.Id}}']);
            const id = r.code === 0 ? r.output.trim() : '';
            if (!id) return false;
            const c = (await this.docker.containers([svc])).get(svc);
            return Boolean(c?.running && c.imageId === id);
        } catch (err) {
            this.log(
                `deploy: whether ${svc} runs the image just built cannot be told (${errMsg(err)}); it is recreated`,
            );
            return false;
        }
    }

    /**
     * `docker compose up -d --no-deps <self>` a moment after the deploy has finished (called from its finally,
     * so the delay runs after the answer, whatever the deploy took), from a helper container:
     * the recreate stops this container, and a compose started in it would die with it half way (the new
     * container made under compose's temporary name, never started). The helper is this image's own
     * docker CLI with the socket and the stack directory mounted; it outlives us and finishes the switch.
     */
    recreateSelfLater(self, {force = false} = {}) {
        const t = setTimeout(async () => {
            try {
                const me = await this.docker.container(self);
                if (!me?.image) throw new Error(`no container ${self} to take the image from`);
                this.log(`recreating ${self} from a helper container (its own definition changed)`);
                const r = await this.run([
                    'run',
                    '-d',
                    '--rm',
                    '--name',
                    `${self}-recreate-${Date.now().toString(36)}`,
                    '-v',
                    `${this.socketPath}:/var/run/docker.sock`,
                    '-v',
                    `${this.stackDir}:${this.stackDir}`,
                    '-w',
                    this.stackDir,
                    '--entrypoint',
                    'docker',
                    me.image,
                    'compose',
                    'up',
                    '-d',
                    '--no-deps',
                    // A configuration change leaves the container's definition as it is: compose would call it up to date.
                    ...(force ? ['--force-recreate'] : []),
                    self,
                ]);
                if (r.code !== 0) throw new Error(r.output.trim().slice(-300));
            } catch (err) {
                this.log(`recreating ${self}: ${errMsg(err)}`);
            }
        }, this.selfRecreateDelayMs);
        t.unref?.();
    }

    async waitJob(id, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const job = this.backups.job(id);
            if (job?.done) return {ok: job.ok === true, error: job.error, stopped: job.stopped};
            await new Promise((res) => setTimeout(res, 5000));
        }
        return {ok: false, error: `the backup (job ${id}) did not finish in ${Math.round(timeoutMs / 60_000)} min`};
    }
}

/** The compose project name of a stack directory, as compose resolves it (the config's `name`), or null. */
export async function composeProjectName(stackDir, log, run = (args) => dockerRun(args, {cwd: stackDir})) {
    const r = await run(['compose', 'config', '--format', 'json']);
    if (r.code !== 0) {
        log(`docker compose config failed, so the project name is not known: ${r.output.trim().slice(-300)}`);
        return null;
    }
    try {
        return JSON.parse(r.output).name ?? null;
    } catch (err) {
        log(`docker compose config did not answer in JSON, so the project name is not known: ${errMsg(err)}`);
        return null;
    }
}

export function composeFile(stackDir) {
    return COMPOSE_FILES.find((f) => fs.existsSync(path.join(stackDir, f))) ?? 'docker-compose.yaml';
}

/** `./<name>-data` bind sources of the compose file: created as this process's user before Docker makes them root-owned. */
export function dataDirs(composeText) {
    const out = new Set();
    // `- ./x-data:/d`, `"./x-data:/d"` and `source: ./x-data` alike
    for (const m of String(composeText ?? '').matchAll(/(?:^|["'\s-])\.\/([A-Za-z0-9_-]+-data)(?=[/:"'\s])/gm))
        out.add(m[1]);
    return [...out];
}

function relContext(ctx, stackDir) {
    const rel = path.isAbsolute(ctx) ? path.relative(stackDir, ctx) : ctx.replace(/^\.\//, '');
    return rel === '' ? '.' : rel.replace(/\/+$/, '');
}

function shellRun(cmd, cwd) {
    return new Promise((resolve) => {
        import('node:child_process').then(({exec}) => {
            exec(cmd, {cwd, maxBuffer: 64 * 1024 * 1024, env: process.env}, (err, stdout, stderr) => {
                resolve({code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, output: `${stdout}${stderr}`});
            });
        });
    });
}
