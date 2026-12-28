/** Durable state as one JSON file per key under the data directory. */

import fs from 'node:fs';
import path from 'node:path';
import {errMsg, isAbsent} from '../updates/refs.js';

export class FileStore {
    constructor(dir) {
        this.dir = dir;
        fs.mkdirSync(dir, {recursive: true});
    }

    file(key) {
        return path.join(this.dir, `${String(key).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
    }

    /** The value, or null when nothing was ever stored. A file that is there and cannot be read or parsed throws. */
    async get(key) {
        const file = this.file(key);
        try {
            return JSON.parse(fs.readFileSync(file, 'utf-8'));
        } catch (err) {
            if (isAbsent(err)) return null;
            throw new Error(`reading ${file}: ${errMsg(err)}`);
        }
    }

    async set(key, value) {
        const file = this.file(key);
        if (value === null || value === undefined) {
            try {
                fs.unlinkSync(file);
            } catch (err) {
                if (!isAbsent(err)) throw err;
            }
            return;
        }
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
        fs.renameSync(`${file}.tmp`, file);
    }
}
