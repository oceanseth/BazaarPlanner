const { setup, boards, fight, ruled, report } = await import('./helpers/cardFights.js');
setup();

test('every item, at its lowest tier and at Diamond', () => {
    for (const tier of [0, 3]) boards(ruled.map(i => ({ name: i.name, tier }))).forEach(b => fight({ items: b }, b.map(c => c.name).join(', '), 20));
    report();
});
