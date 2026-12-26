const { items, skills, monsters } = await import('./helpers/arena.js');
const { setup, fight, failures, report } = await import('./helpers/cardFights.js');
setup();

test('every skill', () => {
    const names = Object.keys(skills);
    for (let i = 0; i < names.length; i += 4) {
        fight({ skills: names.slice(i, i + 4), items: ['Cutlass', { name: 'Fang', enchant: 'Fiery' }, 'Shadowed Cloak'] }, names.slice(i, i + 4).join(', '), 20);
    }
    report();
});
test('every monster can be put on a board', () => {
    for (const m of Object.values(monsters)) {
        for (const i of m.items) if (!items[i.name]) failures.push(`${m.name}: no item ${i.name}`);
        for (const s of m.skills) if (!skills[s.name]) failures.push(`${m.name}: no skill ${s.name}`);
        if (!failures.length) fight({ items: m.items, player: { maxHealth: m.health } }, m.name, 20);
    }
    report();
});
