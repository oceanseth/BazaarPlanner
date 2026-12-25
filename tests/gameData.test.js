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
test('every monster fits on a board', async () => {
    const { items, Item } = await import('./helpers/arena.js');
    const width = m => m.items.reduce((n, i) => n + Item.sizeOf({ ...i, tags: items[i.name].tags }), 0);
    expect(Object.values(readFolder('monsters')).filter(m => width(m) > 10).map(m => `${m.name} ${width(m)}`)).toEqual([]);
});
