// Bundles data/{items,skills,monsters}/*.json into items.js, skills.js and monsters.js.
// The site loads those three files; the JSON files are what you edit.
//
//   npm run data:build           write the bundles
//   npm run data:build -- --check   fail if they're out of date (used by the tests)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function readFolder(kind) {
    const folder = join(root, 'data', kind);
    const out = {};
    for (const file of readdirSync(folder).filter(f => f.endsWith('.json')).sort()) {
        let record;
        try {
            record = JSON.parse(readFileSync(join(folder, file), 'utf8'));
        } catch (e) {
            throw new Error(`data/${kind}/${file}: ${e.message}`);
        }
        if (out[record.name]) throw new Error(`data/${kind}/${file}: "${record.name}" is defined twice`);
        out[record.name] = record;
    }
    return out;
}

const NOTE = kind => `// Generated from data/${kind}/ by \`npm run data:build\`. Don't edit this file.\n`;

/**
 * One line per record, so diffs stay readable. Most enchantment rules are identical across
 * hundreds of items, so those are written once and shared by reference.
 */
export function bundle(kind) {
    const records = readFolder(kind);
    const counts = new Map();
    const eachEnchant = f => {
        for (const r of Object.values(records)) {
            for (const [name, rules] of Object.entries(r.rules?.enchants ?? {})) f(r, name, JSON.stringify(rules));
        }
    };
    eachEnchant((r, name, json) => counts.set(json, (counts.get(json) ?? 0) + 1));
    const shared = new Map();
    eachEnchant((r, name, json) => {
        if (counts.get(json) > 1 && !shared.has(json)) shared.set(json, shared.size);
    });

    let out = NOTE(kind);
    if (shared.size) out += `const E = [\n${[...shared.keys()].join(',\n')}\n];\n`;
    out += `export const ${kind} = {\n`;
    out += Object.entries(records).map(([name, r]) => {
        const refs = [];
        const json = JSON.stringify(r, function (key, value) {
            // Only the direct children of rules.enchants.
            if (this === r.rules?.enchants && shared.has(JSON.stringify(value))) {
                refs.push(shared.get(JSON.stringify(value)));
                return `@@E${refs.at(-1)}@@`;
            }
            return value;
        });
        return `${JSON.stringify(name)}: ${json.replace(/"@@E(\d+)@@"/g, 'E[$1]')}`;
    }).join(',\n');
    return out + '\n};\n';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const check = process.argv.includes('--check');
    let stale = false;
    for (const kind of ['items', 'skills', 'monsters']) {
        const path = join(root, `${kind}.js`);
        const next = bundle(kind);
        if (check) {
            if (readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== next) {
                console.error(`${kind}.js is out of date. Run: npm run data:build`);
                stale = true;
            }
        } else {
            writeFileSync(path, next);
            console.log(`${kind}.js  ${(next.length / 1e6).toFixed(2)} MB`);
        }
    }
    process.exitCode = stale ? 1 : 0;
}
