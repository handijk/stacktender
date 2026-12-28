/** Small helpers shared by the update modules: image references, ids, dates, windows. */

import {createHash} from 'node:crypto';

export const idOf = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 8);

export const daysBetween = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) : null);

/** "repo[:tag][@sha256:…]"; a colon before the last slash is a registry port, not a tag. */
export function parseRef(ref) {
    const [rest, digest] = String(ref).split('@');
    const colon = rest.lastIndexOf(':');
    const tagged = colon > rest.lastIndexOf('/');
    return {
        name: tagged ? rest.slice(0, colon) : rest,
        tag: tagged ? rest.slice(colon + 1) : '',
        digest: digest ?? null,
    };
}

/** A version as findings carry it: the tag, with "@digest" when the pin has one. */
export const versionOf = (tag, digest) => [tag, digest].filter(Boolean).join('@');

/** For people: a digest cut to its first twelve characters. */
export const shortVersion = (v) =>
    v == null ? null : String(v).replace(/@sha256:([0-9a-f]{12})[0-9a-f]*/, '@sha256:$1…');

/** Minutes since local midnight in the zone. */
export function localMinutes(tz, now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(now);
    const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return get('hour') * 60 + get('minute');
}

/** The local date as YYYY-MM-DD and the weekday (0 = Sunday) in the zone. */
export function localParts(tz, now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    return {date: `${get('year')}-${get('month')}-${get('day')}`, minutes: localMinutes(tz, now), weekday};
}

export const toMinutes = (s) => {
    const [h, m] = String(s).split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
};

/** Whether the local time is inside {from, to}; a window past midnight ("22:00"–"05:00") wraps. */
export function inWindow(w, tz, now = new Date()) {
    const cur = localMinutes(tz, now);
    const from = toMinutes(w.from);
    const to = toMinutes(w.to);
    return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

/** The JSON in a file, or null when it is not there. Unreadable, or not JSON: see `tolerate`. */
export const readJson = (fs, file, log) => {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
        tolerate(err, `reading ${file}`, log);
        return null;
    }
};

export const removeFile = (fs, file, log) => {
    try {
        fs.unlinkSync(file);
    } catch (err) {
        tolerate(err, `removing ${file}`, log);
    }
};

export const errMsg = (err) => (err instanceof Error ? err.message : String(err));

/**
 * The tail of a one-at-a-time chain: settles when `p` does and never rejects, so the next piece of
 * work starts whatever became of this one. `p` itself still carries its failure to whoever asked.
 */
export const settled = (p) =>
    p.then(
        () => undefined,
        // eslint-disable-next-line no-restricted-syntax -- not dropped: the caller holds `p` and gets the failure from it
        () => undefined,
    );

/** "It is not there": the one failure a read may answer with null without a word. */
export const isAbsent = (err) => err?.code === 'ENOENT' || err?.code === 'ENOTDIR';

/**
 * For a failure on a path where the work goes on without the value. An absence passes. Anything
 * else is said through `log`, or thrown when the caller gave none: no failure is dropped unseen.
 */
export const tolerate = (err, what, log) => {
    if (isAbsent(err)) return;
    const line = `${what}: ${errMsg(err)}`;
    if (!log) throw new Error(line);
    log(`${line}; carrying on without it`);
};
