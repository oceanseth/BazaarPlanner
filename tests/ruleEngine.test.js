// What each mechanic should do. Uses made-up cards, so a balance patch can't break these tests.
const { arena, items, skills, Item, RuleEngine } = await import('./helpers/arena.js');

const SELF = { type: 'Self' };
const enemy = { type: 'PlayerRelative', TargetMode: 'Opponent' };
const me = { type: 'PlayerRelative', TargetMode: 'Self' };
const mine = extra => ({ type: 'Section', TargetSection: 'SelfHand', ...extra });
const fired = { type: 'CardFired' };
const add = (AttributeType, Value, Target = SELF) => ({ type: 'ModifyAttribute', AttributeType, Operation: 'Add', Value, Target });
const list = xs => Object.fromEntries(xs.map((x, i) => [i, x]));

function card(name, { attributes = {}, abilities = [], auras = [], tags = [], cooldown = null, size = 'Small', enchants = {}, silver, ...rest }) {
    items[name] = {
        name, cardId: name, tier: 0, tags: ['Common', size, ...tags], cooldown, ammo: attributes.AmmoMax ?? null, text: [`${name} text`],
        enchants: Object.fromEntries(Object.keys(enchants).map(k => [k, `${k} text`])), ...rest,
        rules: {
            tiers: { Bronze: { attributes: { ...(cooldown && { CooldownMax: cooldown * 1000 }), ...attributes } }, ...(silver && { Silver: { attributes: silver } }) },
            abilities: list(abilities), auras: list(auras), enchants,
        },
    };
}
const hit = { Trigger: fired, Action: { type: 'PlayerDamage', Target: enemy } };
card('Knife', { cooldown: 2, attributes: { DamageAmount: 10 }, silver: { DamageAmount: 20 }, abilities: [hit], tags: ['Weapon', 'Damage'],
    enchants: { Radiant: { attributes: { PercentFreezeReduction: 100, PercentSlowReduction: 100, DestroyImmunity: 1 } }, Obsidian: { auras: { e1: { Action: { ...add('DamageAmount', 2), Operation: 'Multiply' } } } } } });
card('Dummy', { cooldown: 9 });
const tough = { items: ['Dummy'], player: { maxHealth: 100000 } };
const log = a => a.battle.combatLogEntries.join('\n');

test('values follow the tier, and later tiers keep what they do not change', () => {
    const a = arena({ items: ['Knife', { name: 'Knife', tier: 1 }] }, tough).start();
    expect([a.item(0).damage, a.item(1).damage]).toEqual([10, 20]);
    expect(a.item(1).cooldown).toBe(2000);
});

test('auras apply while true and undo themselves, on top of gains made during the fight', () => {
    card('Banner', { auras: [{ Action: add('DamageAmount', 5, { type: 'Positional', TargetMode: 'RightCard' }) }] });
    card('Whetstone', { cooldown: 3, abilities: [{ Trigger: fired, Action: add('DamageAmount', 7, { type: 'Positional', TargetMode: 'LeftCard' }) }] });
    const a = arena({ items: ['Banner', 'Knife', 'Whetstone'] }, tough).start();
    expect(a.item(1).damage).toBe(15);
    a.run(3.5);
    expect(a.item(1).damage).toBe(22);
    a.item(0).destroy(a.item(0));
    a.run(0.2);
    expect(a.item(1).damage).toBe(17);
});

test('multipliers apply after additions', () => {
    card('Banner', { auras: [{ Action: add('DamageAmount', 5, { type: 'Positional', TargetMode: 'RightCard' }) }] });
    const a = arena({ items: ['Banner', { name: 'Knife', enchant: 'Obsidian' }] }, tough).start();
    expect(a.item(1).damage).toBe(30);
});

test('auras can read values that other auras set', () => {
    card('Shieldmaker', { attributes: { ShieldApplyAmount: 0 }, auras: [{ Action: add('ShieldApplyAmount', { type: 'CardAttribute', AttributeType: 'DamageAmount', Target: { type: 'Positional', TargetMode: 'RightCard' } }) }] });
    const a = arena({ items: ['Shieldmaker', { name: 'Knife', enchant: 'Obsidian' }] }, tough).start();
    expect(a.item(0).shield).toBe(20);
});

test('percent cooldown reduction adds up, keeps charge progress and stops at 1 second', () => {
    card('Clock', { cooldown: 4, attributes: { ChargeAmount: 0 }, abilities: [{ Trigger: fired, Action: add('PercentCooldownReduction', 25, mine({ ExcludeSelf: true })) }] });
    card('Slowpoke', { cooldown: 8 });
    const a = arena({ items: ['Clock', 'Slowpoke'] }, tough).start().run(4);
    expect(a.item(1).cooldown).toBe(6000);
    expect(a.item(1).effectiveBattleTime / 6000).toBeCloseTo(0.5, 1);
    a.run(16);
    expect(a.item(1).cooldown).toBe(1000);
});

test('"when you Slow" reacts to your own slows only, and cannot crit', () => {
    card('Net', { cooldown: 3, attributes: { SlowAmount: 1000, SlowTargets: 1 }, abilities: [{ Trigger: fired, Action: { type: 'Slow', Target: { type: 'Random', TargetSection: 'OpponentHand' } } }] });
    card('Sting', { cooldown: 60, attributes: { DamageAmount: 10, CritChance: 100 }, tags: ['Weapon', 'Damage'],
        abilities: [{ Trigger: { type: 'CardPerformedSlow', Subject: { type: 'Section', TargetSection: 'SelfBoard' } }, Action: { type: 'PlayerDamage', Target: enemy } }] });
    const a = arena({ items: ['Net', 'Sting'] }, { ...tough, items: ['Net'] }).start().run(4);
    expect(a.item(1).battleStats.damage).toBe(10);
    expect(log(a)).not.toMatch('Sting critically');
});

test('Radiant ignores Freeze, Slow and Destroy', () => {
    card('Bully', { cooldown: 2, attributes: { SlowAmount: 1000, FreezeAmount: 1000 }, abilities: ['Slow', 'Freeze', 'Destroy'].map(type => ({ Trigger: fired, Action: { type, Target: { type: 'Section', TargetSection: 'OpponentHand' } } })) });
    const a = arena({ items: [{ name: 'Knife', enchant: 'Radiant' }, 'Knife'] }, { ...tough, items: ['Bully'] }).start().run(2);
    expect([a.item(0).slowTimeRemaining, a.item(0).freezeTimeRemaining, a.item(0).isDestroyed]).toEqual([0, 0, false]);
    expect(a.item(1).isDestroyed).toBe(true);
});

test('a destroyed card still runs "when this is destroyed", and Repair brings it back', () => {
    card('Urn', { attributes: { HealAmount: 30 }, abilities: [{ Trigger: { type: 'BeforeCardDestroyed', Subject: SELF }, Action: { type: 'PlayerShieldApply', ReferenceValue: 30, Target: me } }] });
    card('Mechanic', { cooldown: 3, abilities: [{ Trigger: fired, Action: { type: 'Repair', TargetCount: 1, Target: { type: 'Random', TargetSection: 'SelfHand' } } }] });
    const a = arena({ items: ['Urn', 'Mechanic'] }, tough).start().run(1);
    a.item(0).destroy(a.item(1));
    expect(a.me.shield).toBe(30);
    expect(a.item(0).isDestroyed).toBe(true);
    a.run(3);
    expect(a.item(0).isDestroyed).toBe(false);
});

test('Ammo runs out and Reload refills it', () => {
    card('Pistol', { cooldown: 1, attributes: { DamageAmount: 1, AmmoMax: 2 }, abilities: [hit], tags: ['Ammo', 'Weapon'] });
    card('Loader', { cooldown: 6, attributes: { ReloadTargets: 1 }, abilities: [{ Trigger: fired, Action: { type: 'Reload', Target: mine({ ExcludeSelf: true }) } }] });
    const a = arena({ items: ['Pistol', 'Loader'] }, tough).start().run(5);
    expect([a.item(0).battleStats.useCount, a.item(0).ammo]).toEqual([2, 0]);
    a.run(4);
    expect(a.item(0).battleStats.useCount).toBe(4);
});

test('Rage: at 100 you are Enraged for 5 seconds, unfrozen, with 10% shorter cooldowns', () => {
    card('Drum', { cooldown: 2, attributes: { RageApplyAmount: 100 }, abilities: [{ Trigger: fired, Action: { type: 'PlayerRageApply', Target: me } }] });
    card('Slowpoke', { cooldown: 8 });
    const a = arena({ items: ['Drum', 'Slowpoke'] }, tough).start().run(1);
    a.item(1).applyFreeze(5);
    a.run(1);
    expect([a.me.enraged, a.item(1).cooldown, a.item(1).freezeTimeRemaining]).toEqual([true, 7200, 0]);
    a.item(0).destroy(a.item(0));
    a.run(5.1);
    expect([a.me.enraged, a.item(1).cooldown]).toEqual([false, 8000]);
});

test('Tempo costs are paid, or the ability does nothing', () => {
    card('Gambit', { cooldown: 3, attributes: { DamageAmount: 10 }, tags: ['Tempo'], abilities: [{ Trigger: fired, Action: { type: 'PlayerDamage', Target: enemy, Cost: { type: 'CostPlayerAttribute', PlayerAttributeType: 'Tempo', Value: 5 } } }] });
    const a = arena({ items: ['Gambit'] }, tough).start().run(4);
    expect([a.me.tempo, a.item(0).battleStats.damage]).toEqual([4, undefined]);
    a.run(3);
    expect([a.me.tempo, a.item(0).battleStats.damage]).toEqual([2, 10]);
});

test('Transform swaps the item for the fight and puts the original back', () => {
    const query = { Groups: [{ Filters: [{ type: 'SpawnFilterIdList', Ids: ['Knife'] }] }], Limit: 1 };
    card('Egg', { cooldown: 1, abilities: [{ Trigger: fired, Action: { type: 'Transform', Target: SELF, SpawnContext: query } }] });
    const a = arena({ items: ['Dummy', 'Egg'] }, tough).start().run(4);
    expect(a.me.board.items.map(i => i.name)).toEqual(['Dummy', 'Knife']);
    expect(a.item(1).battleStats.damage).toBeGreaterThan(0);
    a.battle.resetBattle();
    expect(a.me.board.items.map(i => i.name)).toEqual(['Dummy', 'Egg']);
});

test('Mirror copies the item as built, with its own enchantment on top', () => {
    const left = { type: 'Positional', TargetMode: 'LeftCard' };
    const query = { Groups: [{ Filters: [{ type: 'SpawnFilterTarget', Target: left }] }], Limit: 1 };
    card('Glass', { cooldown: 1, enchants: { Obsidian: {} }, abilities: [{ Trigger: fired, Action: { type: 'MirrorTransform', Target: SELF, SpawnContext: query } }] });
    const copyOf = (source, glass = {}) => {
        const a = arena({ items: [source, { name: 'Glass', ...glass }] }, tough).start().run(1.5);
        expect(a.me.board.items.length).toBe(2);
        return a.item(1);
    };
    expect(copyOf({ name: 'Knife', tier: 1 })).toMatchObject({ damage: 20, tier: 1 });
    expect(copyOf({ name: 'Knife', enchant: 'Radiant' }).enchant).toBe('Radiant');
    expect(copyOf({ name: 'Knife', enchant: 'Radiant' }, { enchant: 'Obsidian' })).toMatchObject({ damage: 20, enchant: 'Obsidian' });
});

test('UniqueCardCount counts each card once', () => {
    card('Census', { attributes: { DamageAmount: 1 }, auras: [{ Action: add('DamageAmount', { type: 'UniqueCardCount', Target: mine() }) }] });
    expect(arena({ items: ['Knife', 'Knife', 'Dummy', 'Census'] }, tough).start().item(3).damage).toBe(4);
});

test('two items that use each other do not hang the fight', () => {
    const echo = { Trigger: { type: 'ItemUsed', Subject: mine({ ExcludeSelf: true }) }, Action: { type: 'ForceUse', Target: SELF } };
    card('Ping', { cooldown: 1, abilities: [echo] });
    card('Pong', { cooldown: 1, abilities: [echo] });
    const t = Date.now();
    arena({ items: ['Ping', 'Pong'] }, tough).start().run(3);
    expect(Date.now() - t).toBeLessThan(5000);
});

test('a finished quest adds its reward, with values for the tier', () => {
    card('Shrine', { cooldown: 2, silver: {}, quests: { 'Buy 3 Relics': 'Poison (5 » 10)' } });
    items.Shrine.rules.quests = [{ tiers: { Bronze: { attributes: { PoisonApplyAmount: 5 } }, Silver: { attributes: { PoisonApplyAmount: 10 } } }, abilities: { q1: { Trigger: fired, Action: { type: 'PlayerPoisonApply', Target: enemy } } } }];
    const a = arena({ items: [{ name: 'Shrine', tier: 1, quest_1: 3 }, { name: 'Shrine', tier: 1, quest_1: 2 }] }, tough).start().run(2);
    expect([a.item(0).battleStats.poison, a.item(1).battleStats.poison]).toEqual([10, undefined]);
});

test('cards whose names start like an enchantment keep their own rules', () => {
    expect(Item.stripEnchantFromName('Heavy Crossbow')).toEqual(['Heavy Crossbow', '']);
    expect(Item.stripEnchantFromName('Heavy Cutlass')).toEqual(['Cutlass', 'Heavy']);
    const usesText = Object.keys(skills).filter(name => !arena({ items: ['Knife'], skills: [name] }).me.board.skills[0].itemProxy.ruleState);
    expect(usesText).toEqual([]);
});

test('an enchantment condition without a name matches items that have none', () => {
    const plain = { type: 'HasEnchantment' };
    const boost = (n, Conditions) => ({ Action: add('DamageAmount', n, mine({ Conditions })) });
    card('Loom', { auras: [boost(1, plain), boost(100, { ...plain, IsNot: true })] });
    const a = arena({ items: ['Knife', { name: 'Knife', enchant: 'Radiant' }, 'Loom'] }, tough).start();
    expect([a.item(0).damage, a.item(1).damage]).toEqual([11, 110]);
});

test('cards react to taking damage, being charged and transforming', () => {
    const count = (type, Subject, extra) => ({ Trigger: { type, Subject, ...extra }, Action: add('Custom_1', 1) });
    card('Bruise', { cooldown: 9, abilities: [count('PlayerDamaged', me)] });
    card('Battery', { cooldown: 9, abilities: [count('CardCharged', mine({ ExcludeSelf: true }))] });
    card('Charger', { cooldown: 2, attributes: { ChargeAmount: 1000 }, abilities: [{ Trigger: fired, Action: { type: 'Charge', Target: { type: 'Positional', TargetMode: 'LeftCard' } } }] });
    card('Observer', { cooldown: 9, abilities: [count('CardAfterTransform', SELF, { Target: mine() })] });
    const seen = i => i.ruleAttrs.Custom_1 ?? 0;
    const a = arena({ items: ['Bruise', 'Battery', 'Observer', 'Dummy', 'Charger', 'Egg'], player: { maxHealth: 100000 } }, { items: ['Knife'], player: { maxHealth: 100000 } }).start().run(4.5);
    expect(['Bruise', 'Battery', 'Observer'].map(n => seen(a.me.board.items.find(i => i.name === n)))).toEqual([2, 2, 1]);
});

test('a card that saves you can destroy itself', () => {
    const unused = [{ type: 'CardCount', Subject: { ...SELF, Conditions: { type: 'Attribute', Attribute: 'Custom_0', ComparisonOperator: 'Equal', ComparisonValue: 0 } }, Comparison: 'Equal', Amount: 1 }];
    card('Charm', { attributes: { HealAmount: 50, Custom_0: 0 }, abilities: [
        { Trigger: { type: 'PlayerDied', Subject: me }, Action: { type: 'PlayerReviveHeal', Target: me }, Prerequisites: unused },
        { Trigger: { type: 'PlayerDied', Subject: me }, Action: add('Custom_0', 1), Priority: 'Immediate' },
        { Trigger: { type: 'CardPerformedHeal', Subject: SELF }, Action: { type: 'Disable', Target: SELF }, Prerequisites: unused, Priority: 'Low' },
    ] });
    const a = arena({ items: ['Charm'], player: { maxHealth: 100 } }, { items: [{ name: 'Knife', tier: 1 }], player: { maxHealth: 100000 } }).start().run(10.5);
    expect([a.me.health, a.item(0).isDestroyed]).toEqual([50, true]);
});

test('edited text wins over the rules', () => {
    const a = arena({ items: [{ name: 'Knife', text: ['Heal 25'], tier: 0 }] }, tough).start();
    expect(a.item(0).ruleState).toBeNull();
    expect(a.item(0).heal).toBe(25);
});

test('the same seed gives the same fight', () => {
    const names = ['Cutlass', 'Shadowed Cloak'].filter(n => items[n]);
    const run = () => log(arena({ items: [...names, 'Knife'] }, { items: [{ name: 'Fang', enchant: 'Icy' }], player: { maxHealth: 400, name: 'foe' } }, 'abc').start().run(20)).replace(/P\d+/g, 'P');
    expect(run()).toBe(run());
});

test('fighting leaves the shared card library untouched', () => {
    const before = JSON.stringify(skills);
    const a = arena({ items: ['Knife'], skills: Object.keys(skills).slice(0, 5).map(name => ({ name, tier: 3 })) }, tough).start().run(5);
    a.me.clone();
    expect(JSON.stringify(skills)).toBe(before);
    expect([...RuleEngine.unsupported]).toEqual([]);
});
