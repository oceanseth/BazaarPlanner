// Puts cards through real fights, for the allCards tests. Catches rules the engine doesn't know, crashes and hangs;
// ruleEngine.test.js checks that mechanics do the right thing.
import { jest } from '@jest/globals';
import { arena, items, RuleEngine } from './arena.js';

export function setup() {
    jest.setTimeout(120000);
    beforeAll(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
    beforeEach(() => { failures.length = 0; });
    afterAll(() => {
        if (RuleEngine.unsupported.size) throw new Error(`Rules the engine does not know:\n${[...RuleEngine.unsupported].join('\n')}`);
    });
}

const width = d => (d.tags.includes('Small') ? 1 : d.tags.includes('Medium') ? 2 : 3);
/** Splits cards into boards of at most 10 slots. */
export function boards(cards) {
    const out = [[]];
    let used = 0;
    for (const c of cards) {
        const w = width(items[c.name]);
        if (used + w > 10) { out.push([]); used = 0; }
        out.at(-1).push(c);
        used += w;
    }
    return out;
}
const foe = {
    items: [{ name: 'Fang', enchant: 'Toxic' }, 'Cutlass', { name: 'Fang', enchant: 'Icy' }, { name: 'Fang', enchant: 'Heavy' }],
    player: { maxHealth: 3000 },
};
export const failures = [];
export function fight(mine, label, seconds) {
    try {
        const a = arena({ player: { maxHealth: 1500, gold: 20 }, ...mine }, foe, label).start().run(seconds);
        for (const i of a.me.board.items) {
            for (const k of ['damage', 'heal', 'shield', 'burn', 'poison', 'regen', 'crit', 'cooldown', 'multicast', 'value', 'ammo']) {
                if (!Number.isFinite(Number(i[k] ?? 0))) failures.push(`${i.name}: ${k} is ${i[k]}`);
            }
        }
        for (const p of [a.me, a.foe]) for (const k of ['health', 'maxHealth', 'shield', 'burn', 'poison', 'regen']) {
            if (!Number.isFinite(p[k])) failures.push(`${label}: player ${k} is ${p[k]}`);
        }
    } catch (e) {
        failures.push(`${label}: ${e.stack.split('\n').slice(0, 4).join(' | ')}`);
    }
}
export const ruled = Object.values(items).filter(i => i.rules);
export const report = () => expect([...new Set(failures)].slice(0, 40)).toEqual([]);
export const enchants = [...new Set(ruled.flatMap(i => Object.keys(i.enchants)))];
export function testEnchant(enchant) {
    const able = ruled.filter(i => i.enchants[enchant]).map(i => ({ name: i.name, enchant, tier: 1 }));
    boards(able).forEach(b => fight({ items: b }, `${enchant} ${b.map(c => c.name).join(', ')}`, 10));
    report();
}
