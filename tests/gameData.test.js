// The generated bundles match data/, and nothing in the text was left unfilled.
import { readFolder, bundle } from '../scripts/build-data.mjs';
import fs from 'node:fs';

test.each(['items', 'skills', 'monsters'])('%s.js is up to date (run npm run data:build)', kind => {
    expect(fs.readFileSync(`${kind}.js`, 'utf8').replaceAll('\r\n', '\n') === bundle(kind)).toBe(true);
});
test('no unresolved {ability.0} style values', () => {
    const bad = ['items', 'skills'].flatMap(k => Object.values(readFolder(k)))
        .filter(r => /\0|\{|,,/.test([...r.text, ...Object.values(r.enchants ?? {}), ...Object.values(r.quests ?? {})].join('\n'))).map(r => r.name);
    expect(bad).toEqual([]);
});
