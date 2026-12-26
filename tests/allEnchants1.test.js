const { setup, enchants, testEnchant } = await import('./helpers/cardFights.js');
setup();

// Split over three files so Jest runs them in parallel.
test.each(enchants.filter((_, i) => i % 3 === 0))('every item with %s', testEnchant);
