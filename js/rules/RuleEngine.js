// Runs the game's own card rules (the `rules` field in data/items and data/skills).
//
// A card has abilities and auras:
//   ability: when Trigger happens and all Prerequisites hold, do Action
//   aura:    while the card is active and all Prerequisites hold, Action modifies attributes
//
// Nothing here is specific to one card. To add a mechanic, add an entry to ACTIONS (something
// a card does), CONDITIONS (a filter on cards) or VALUES (a number), or emit() a new event.
//
// Rules use the game's attribute names and units (DamageAmount, HasteAmount in ms). The rest of
// the simulator uses Item and Player properties (damage, haste in seconds). CARD_PROPS and
// PLAYER_PROPS map between them, so rule cards and text-parsed cards work on the same board.

const TIERS = ['Bronze', 'Silver', 'Gold', 'Diamond', 'Legendary'];
const PRIORITY = { Immediate: 5, Highest: 4, High: 3, Medium: 2, Low: 1, Lowest: 0 };
const CRITTABLE = ['Damage', 'Weapon', 'Heal', 'Shield', 'Burn', 'Poison', 'Regen'];
const ENRAGED_COOLDOWN_REDUCTION = 10; // percent
const MIN_COOLDOWN = 1000;
const MAX_RUNS_PER_FLUSH = 300; // stops two cards that trigger each other from hanging the page
const MAX_AURA_PASSES = 6;

/** Item types that count for "for each Type". Tags also holds heroes, sizes and hidden tags. */
export const TYPE_TAGS = new Set([
    'Ammo', 'Apparel', 'Aquatic', 'Core', 'Dinosaur', 'Dragon', 'Drone', 'Food', 'Friend', 'Instrument', 'Loot',
    'Potion', 'Property', 'Ray', 'Reagent', 'Relic', 'Tech', 'Tool', 'Toy', 'Trap', 'Vehicle', 'Weapon',
]);
TYPE_TAGS.delete('Ammo'); // a hidden tag in the game data, not a type

// attribute: [Item property, units per property unit, offset]
const CARD_PROPS = {
    DamageAmount: ['damage', 1, 0],
    ShieldApplyAmount: ['shield', 1, 0],
    HealAmount: ['heal', 1, 0],
    BurnApplyAmount: ['burn', 1, 0],
    PoisonApplyAmount: ['poison', 1, 0],
    RegenApplyAmount: ['regen', 1, 0],
    CritChance: ['crit', 1, 0],
    DamageCrit: ['critMultiplier', 1, 0],
    Lifesteal: ['lifesteal', 1, 0],
    SellPrice: ['value', 1, 0],
    ChargeAmount: ['charge', 1000, 0],
    HasteAmount: ['haste', 1000, 0],
    SlowAmount: ['slow', 1000, 0],
    FreezeAmount: ['freeze', 1000, 0],
    CooldownMax: ['cooldown', 1, 0],
    AmmoMax: ['maxAmmo', 1, 0],
    Multicast: ['multicast', 1, 1], // Item.multicast counts extra uses
    // Changed by play, never by auras:
    Ammo: ['ammo', 1, 0],
    Haste: ['hasteTimeRemaining', 1, 0],
    Slow: ['slowTimeRemaining', 1, 0],
    Freeze: ['freezeTimeRemaining', 1, 0],
};
const PLAYER_PROPS = {
    Health: 'health', HealthMax: 'maxHealth', HealthRegen: 'regen', Shield: 'shield', Burn: 'burn',
    Poison: 'poison', Gold: 'gold', Income: 'income', Level: 'level', Prestige: 'prestige',
    PercentDamageReduction: 'damageReduction', Rage: 'rage', RageMax: 'rageMax',
    EnragedDurationMax: 'enragedDurationMax', Tempo: 'tempo',
};
// Set by reset() from the item's own fields, which already include the player's edits.
const SET_BY_RESET = new Set(['CooldownMax', 'AmmoMax', 'Multicast']);
const LABELS = {
    DamageAmount: 'Damage', ShieldApplyAmount: 'Shield', HealAmount: 'Heal', BurnApplyAmount: 'Burn',
    PoisonApplyAmount: 'Poison', RegenApplyAmount: 'Regen', CritChance: '% Crit Chance', SellPrice: 'Value',
    Multicast: 'Multicast', AmmoMax: 'Max Ammo', Ammo: 'Ammo', PercentCooldownReduction: '% Cooldown Reduction',
};

const isPlayer = o => o.hostileTarget !== undefined && o.tags === undefined;

const COMPARE = {
    Equal: (a, b) => a === b,
    NotEqual: (a, b) => a !== b,
    GreaterThan: (a, b) => a > b,
    GreaterThanOrEqual: (a, b) => a >= b,
    LessThan: (a, b) => a < b,
    LessThanOrEqual: (a, b) => a <= b,
};
function compare(a, op, b) {
    if (!COMPARE[op]) return unknown('comparison', op) ?? false;
    return COMPARE[op](a, b);
}

function unknown(kind, type) {
    const key = `${kind}: ${type}`;
    if (!RuleEngine.unsupported.has(key)) console.warn(`RuleEngine: unsupported ${key}`);
    RuleEngine.unsupported.add(key);
    return undefined;
}

// ---------------------------------------------------------------------------
// Boards and cards
// ---------------------------------------------------------------------------

const boardsOf = board => [board, board?.player?.hostileTarget?.board].filter((b, i, all) => b && all.indexOf(b) === i);
const activeItems = board => (board ? board.items.filter(i => !i.isDestroyed) : []);
const skillsOf = board => (board?.skills ?? []).map(s => s.itemProxy).filter(Boolean);
const stashOf = board => board?.backpack?.items ?? board?.ruleStash ?? [];
const cardsOf = board => [...activeItems(board), ...skillsOf(board)];
const enemyBoard = card => card.board?.player?.hostileTarget?.board;
const battleOf = card => card.board?.player?.battle;
const nameOf = card => card.name;

const SECTIONS = {
    SelfHand: c => activeItems(c.board),
    SelfBoard: c => cardsOf(c.board),
    SelfStash: c => stashOf(c.board),
    SelfHandAndStash: c => [...activeItems(c.board), ...stashOf(c.board)],
    SelfNeighbors: c => neighbors(c),
    OpponentHand: c => activeItems(enemyBoard(c)),
    OpponentBoard: c => cardsOf(enemyBoard(c)),
    AllHands: c => boardsOf(c.board).flatMap(activeItems),
    AllBoards: c => boardsOf(c.board).flatMap(cardsOf),
    AbsolutePlayerHand: c => activeItems(c.board),
    AbsolutePlayerHandAndStash: c => [...activeItems(c.board), ...stashOf(c.board)],
    AbsolutePlayerSkills: c => skillsOf(c.board),
    TriggerSourceNeighbors: (c, ctx) => (ctx.source ? neighbors(ctx.source) : []),
    SelectionSet: () => [], // the merchant's shelf
};

function neighbors(card) {
    return [leftOf(card), rightOf(card)].filter(Boolean);
}
// Not Item.getItemToTheLeft(): these also work for a card that was just destroyed.
function leftOf(card) {
    return activeItems(card.board).find(i => i.startIndex + i.size === card.startIndex);
}
function rightOf(card) {
    return activeItems(card.board).find(i => card.startIndex + card.size === i.startIndex);
}

const POSITIONS = {
    Neighbor: neighbors,
    LeftCard: c => [leftOf(c)].filter(Boolean),
    RightCard: c => [rightOf(c)].filter(Boolean),
    AllLeftCards: c => activeItems(c.board).filter(i => i.startIndex < c.startIndex),
    AllRightCards: c => activeItems(c.board).filter(i => i.startIndex > c.startIndex),
};

const TARGETS = {
    Self: (t, ctx) => [ctx.card],
    Section: (t, ctx) => section(t, ctx),
    Random: (t, ctx) => section(t, ctx),
    XMost: (t, ctx) => section(t, ctx),
    Positional: (t, ctx) => {
        const origin = t.Origin === 'TriggerSource' ? ctx.source : ctx.card;
        if (!origin || origin.isSkill) return [];
        const cards = POSITIONS[t.TargetMode]?.(origin) ?? unknown('position', t.TargetMode) ?? [];
        return t.IncludeOrigin ? [origin, ...cards] : cards;
    },
    TriggerSource: (t, ctx) => (ctx.source && !isPlayer(ctx.source) ? [ctx.source] : []),
    TriggerTarget: (t, ctx) => (ctx.target && !isPlayer(ctx.target) ? [ctx.target] : []),
};
function section(t, ctx) {
    const cards = SECTIONS[t.TargetSection]?.(ctx.card, ctx) ?? unknown('section', t.TargetSection) ?? [];
    // An event about a destroyed card still has to match "one of your items".
    const gone = ctx.destroyed;
    if (gone && !cards.includes(gone)) {
        const mine = gone.board === ctx.card.board;
        const wants = t.TargetSection;
        if (wants.startsWith('All') || (mine ? /^(Self|Absolute)/ : /^Opponent/).test(wants)) return [...cards, gone];
    }
    return cards;
}

/** Every card a target expression can refer to. Picking N of them is up to the caller. */
function resolve(target, ctx) {
    if (!target) return [ctx.card];
    const find = TARGETS[target.type];
    if (!find) return unknown('target', target.type) ?? [];
    let cards = find(target, ctx);
    if (target.ExcludeSelf) cards = cards.filter(c => c !== ctx.card);
    cards = filterCards(cards, target.Conditions, ctx);
    if (target.type === 'XMost') {
        cards = [...cards].sort((a, b) => a.startIndex - b.startIndex);
        if (target.TargetMode === 'RightMostCard') cards.reverse();
    }
    return cards;
}

function resolvePlayers(target, ctx) {
    const self = ctx.card.board?.player;
    const enemy = self?.hostileTarget;
    const byMode = { Self: [self], Player: [self], Opponent: [enemy], Both: [self, enemy] };
    const players = byMode[target?.TargetMode ?? 'Self'] ?? unknown('player', target.TargetMode) ?? [];
    return players.filter(Boolean).filter(p => {
        const c = target?.Conditions;
        if (!c) return true;
        if (c.type !== 'PlayerConditionalAttribute') return unknown('player condition', c.type) ?? false;
        return compare(attr(p, c.Attribute), c.ComparisonOperator, value(c.ComparisonValue, ctx));
    });
}

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

const EXTREMES = {
    AttributeHighest: (cards, c) => extreme(cards, i => attr(i, c.AttributeType), Math.max),
    AttributeLowest: (cards, c) => extreme(cards, i => attr(i, c.AttributeType), Math.min),
    SizeLargest: cards => extreme(cards, i => i.size, Math.max),
    SizeSmallest: cards => extreme(cards, i => i.size, Math.min),
};
function extreme(cards, get, pick) {
    const best = pick(...cards.map(get));
    return cards.filter(c => get(c) === best);
}

function filterCards(cards, cond, ctx) {
    if (!cond || cards.length === 0) return cards;
    if (EXTREMES[cond.type]) return EXTREMES[cond.type](cards, cond);
    if (cond.type === 'And') {
        // "Your lowest-value Weapon" means lowest among Weapons, so extremes go last.
        const sorted = [...cond.Conditions].sort((a, b) => !!EXTREMES[a.type] - !!EXTREMES[b.type]);
        return sorted.reduce((left, c) => filterCards(left, c, ctx), cards);
    }
    if (cond.type === 'Or') {
        const any = new Set(cond.Conditions.flatMap(c => filterCards(cards, c, ctx)));
        return cards.filter(c => any.has(c));
    }
    const test = CONDITIONS[cond.type];
    if (!test) return unknown('condition', cond.type) ?? [];
    return cards.filter(c => test(c, cond, ctx) !== !!cond.IsNot);
}

function matchTags(card, cond) {
    const has = t => hasTag(card, t);
    if (cond.Operator === 'None') return !cond.Tags.some(has);
    if (cond.Operator === 'All') return cond.Tags.every(has);
    return cond.Tags.some(has);
}
const CONDITIONS = {
    Attribute: (card, c, ctx) => compare(attr(card, c.Attribute), c.ComparisonOperator, value(c.ComparisonValue, { ...ctx })),
    Tag: matchTags,
    HiddenTag: matchTags,
    CanCrit: card => attr(card, 'CooldownMax') > 0 && CRITTABLE.some(t => hasTag(card, t)),
    // With no enchantment named, this matches items that have none.
    HasEnchantment: (card, c) => (c.Enchantment ? card.enchant === c.Enchantment : !card.enchant),
    EnchantmentEligible: (card, c) => !card.enchant && !!card.enchants?.[c.Enchantment],
    Id: (card, c) => card.cardId === c.Id,
    PlayerHero: (card, c, ctx) => hasTag(card, ctx.card.board?.player?.hero) === !!c.IsSameAsPlayerHero,
    Size: (card, c) => c.Sizes.includes(['Small', 'Medium', 'Large'][card.size - 1]),
    Tier: (card, c) => c.Tiers.includes(tierName(card)),
    TriggerSource: (card, c, ctx) => card === ctx.source,
    Type: (card, c) => (c.CardType === 'Skill' ? !!card.isSkill : c.CardType === 'Item' && !card.isSkill),
};

const tierName = card => card.rarity || TIERS[parseInt(card.tier)] || 'Bronze';

const PREREQUISITES = {
    CardCount: (p, ctx) => compare(resolve(p.Subject, ctx).length, p.Comparison, p.Amount),
    Player: (p, ctx) => resolvePlayers(p.Subject, ctx).length > 0,
    CardAttributeComparator: (p, ctx) => {
        const [a] = resolve(p.Subject, ctx);
        const [b] = p.SubjectOther ? resolve(p.SubjectOther, ctx) : [a];
        return !!a && !!b && compare(attr(a, p.Attribute), p.Comparison, attr(b, p.AttributeOther));
    },
    // The planner has no run: assume the day is late enough, and no special encounter.
    Run: p => p.Conditions?.type !== 'RunConditionalCurrentEncounter',
};
function allowed(rule, ctx) {
    return (rule.Prerequisites ?? []).every(p => PREREQUISITES[p.type]?.(p, ctx) ?? unknown('prerequisite', p.type) ?? false);
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const sum = list => list.reduce((a, b) => a + b, 0);
const VALUES = {
    CardAttribute: (v, ctx) => {
        const [card] = resolve(v.Target, ctx);
        return card ? attr(card, v.AttributeType) : v.DefaultValue ?? 0;
    },
    // Before multipliers: "double this item's Damage" shouldn't compound with a double-Damage aura.
    CardAttributeUnscaled: (v, ctx) => {
        const [card] = resolve(v.Target, ctx);
        if (!card) return v.DefaultValue ?? 0;
        return card.ruleState?.unscaled?.[v.AttributeType] ?? attr(card, v.AttributeType);
    },
    CardAttributeAggregate: (v, ctx) => sum(resolve(v.Target, ctx).map(c => attr(c, v.AttributeType))),
    CardCount: (v, ctx) => resolve(v.Target, ctx).length,
    UniqueCardCount: (v, ctx) => new Set(resolve(v.Target, ctx).map(c => c.cardId ?? c.name)).size,
    CardTagCount: (v, ctx) => {
        const all = resolve(v.Target, ctx).flatMap(c => tagsOf(c).filter(t => TYPE_TAGS.has(t)));
        return v.Distinct ? new Set(all).size : all.length;
    },
    PlayerAttribute: (v, ctx) => sum(resolvePlayers(v.Target, ctx).map(p => attr(p, v.AttributeType))),
    PlayerAttributeUnscaled: (v, ctx) =>
        sum(resolvePlayers(v.Target, ctx).map(p => p.ruleState?.unscaled?.[v.AttributeType] ?? attr(p, v.AttributeType))),
    AttributeChange: (v, ctx) => Math.abs(ctx.amount ?? 0),
    RangeValue: (v, ctx) => {
        const roll = battleOf(ctx.card)?.battleRNG ? battleOf(ctx.card).battleRandom() : 0.5;
        return Math.floor(v.MinValue + roll * (v.MaxValue - v.MinValue + 1));
    },
};
function value(v, ctx) {
    if (typeof v === 'number') return v;
    if (!v) return 0;
    const get = VALUES[v.type];
    let n = get ? get(v, ctx) : unknown('value', v.type) ?? 0;
    if (v.Modifier) {
        const m = value(v.Modifier.Value, ctx);
        n = v.Modifier.ModifyMode === 'Multiply' ? n * m : n + m;
        if (v.Modifier.ShouldRound) n = Math.round(n);
    }
    return n;
}

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

let scratch = null; // while auras are being calculated: Map(card or player -> {values, tags})

function live(o, name) {
    if (isPlayer(o)) {
        if (name === 'Enraged') return o.enraged ? 1 : 0;
        return (PLAYER_PROPS[name] ? o[PLAYER_PROPS[name]] : o.ruleAttrs?.[name]) || 0;
    }
    if (name === 'Flying') return o.flying ? 1 : 0;
    const map = CARD_PROPS[name];
    return map ? (parseFloat(o[map[0]]) || 0) * map[1] + map[2] : o.ruleAttrs?.[name] ?? 0;
}
function attr(o, name) {
    return scratch?.get(o)?.values[name] ?? live(o, name);
}
function setLive(o, name, v) {
    if (isPlayer(o)) {
        if (PLAYER_PROPS[name]) o[PLAYER_PROPS[name]] = v;
        else (o.ruleAttrs ??= {})[name] = v;
        return;
    }
    const map = CARD_PROPS[name];
    if (name === 'CooldownMax') setCooldown(o, v);
    else if (map) o[map[0]] = (v - map[2]) / map[1];
    else (o.ruleAttrs ??= {})[name] = v;
}

const tagsOf = card => scratch?.get(card)?.tags ?? card.tags;
const hasTag = (card, tag) => tagsOf(card).includes(tag);

/** Changes a cooldown without losing progress: 40% charged stays 40% charged. */
function setCooldown(item, next) {
    const old = item.cooldown;
    if (!(old > 0) || next === old) return;
    if (item.effectiveBattleTime > 0) {
        const progress = item.effectiveBattleTime / old - item.numTriggers;
        item.effectiveBattleTime = next * (item.numTriggers + progress);
    }
    item.cooldown = next;
}

// ---------------------------------------------------------------------------
// Auras
// ---------------------------------------------------------------------------

const OPERATIONS = {
    Add: (m, v) => { m.add += v; },
    Subtract: (m, v) => { m.add -= v; },
    Multiply: (m, v) => { m.mul *= v; },
    AdditiveMultiply: (m, v) => { m.extra += v; },
};

/**
 * Recalculates every aura on both boards.
 *
 * Attributes are `(base + adds) * multipliers`. Abilities and text-parsed cards just change the
 * item's properties. The next refresh sees the difference from what it last wrote and moves it
 * into the base, so nobody else has to know about auras.
 */
function refresh(board) {
    const boards = boardsOf(board);
    const cards = boards.flatMap(b => cardsOf(b).map(card => ({ card, rules: card.ruleState?.auras })));
    const all = [...boards.flatMap(b => [b.player, ...b.items, ...skillsOf(b)])];
    for (const o of all) absorb(o);

    const start = new Map(all.filter(o => o.ruleState).map(o => [o, { values: { ...o.ruleState.base }, tags: o.ruleState.tags }]));
    let result = start;
    try {
        for (let pass = 0; pass < MAX_AURA_PASSES; pass++) {
            scratch = result;
            const mods = new Map();
            for (const { card, rules } of cards) for (const aura of rules ?? []) applyAura(aura, { card }, mods);
            const next = combine(all, mods);
            const settled = same(result, next);
            result = next;
            if (settled) break;
        }
    } finally {
        scratch = null;
    }
    for (const [o, r] of result) commit(o, r);
}

function stateOf(o) {
    return (o.ruleState ??= { abilities: [], auras: [], base: {}, last: {}, unscaled: {}, tags: o.tags ?? null, auraTags: [] });
}
function track(o, name) {
    const s = stateOf(o);
    if (!(name in s.base)) {
        s.base[name] = live(o, name);
        s.last[name] = s.base[name];
    }
    return s;
}
function absorb(o) {
    const s = o.ruleState;
    if (!s) return;
    for (const name in s.base) {
        const now = live(o, name);
        if (now !== s.last[name]) s.base[name] += now - s.last[name];
        s.last[name] = now;
    }
    if (o.tags) s.tags = s.auraTags.length ? o.tags.filter(t => !s.auraTags.includes(t)) : o.tags;
}

function applyAura(aura, ctx, mods) {
    if (!allowed(aura, ctx)) return;
    const a = aura.Action;
    const modify = (o, name, v) => {
        track(o, name);
        if (!mods.has(o)) mods.set(o, { attrs: {}, tags: [] });
        const m = (mods.get(o).attrs[name] ??= { add: 0, mul: 1, extra: 0 });
        (OPERATIONS[a.Operation] ?? (() => unknown('operation', a.Operation)))(m, v);
    };
    const tag = (cards, tags) => {
        for (const c of cards) {
            stateOf(c);
            if (!mods.has(c)) mods.set(c, { attrs: {}, tags: [] });
            mods.get(c).tags.push(...tags);
        }
    };
    let targets = a.type === 'PlayerModifyAttribute' ? resolvePlayers(a.Target, ctx) : resolve(a.Target, ctx);
    // An aura can't re-roll all the time, so "random" (used for ties) means the first match.
    if (a.Target?.type === 'XMost' || a.Target?.type === 'Random') targets = targets.slice(0, 1);
    switch (a.type) {
        case 'ModifyAttribute':
        case 'PlayerModifyAttribute': {
            const v = value(a.Value, ctx);
            targets.forEach(t => modify(t, a.AttributeType, v));
            break;
        }
        case 'AddTagsList': tag(targets, a.Tags); break;
        case 'AddTagsBySource':
            tag(targets, resolve(a.Source, ctx).flatMap(c => tagsOf(c).filter(t => TYPE_TAGS.has(t))));
            break;
        default: unknown('aura', a.type);
    }
}

function combine(all, mods) {
    const next = new Map();
    for (const o of all) {
        const s = o.ruleState;
        if (!s) continue;
        const m = mods.get(o);
        const values = {};
        s.unscaled = {};
        for (const name in s.base) {
            const { add = 0, mul = 1, extra = 0 } = m?.attrs[name] ?? {};
            s.unscaled[name] = s.base[name] + add;
            values[name] = (s.base[name] + add) * mul * (1 + extra);
        }
        if (!isPlayer(o) && s.base.CooldownMax > 0) {
            const percent = (values.PercentCooldownReduction ?? live(o, 'PercentCooldownReduction'))
                + (o.board?.player?.enraged && !o.isSkill ? ENRAGED_COOLDOWN_REDUCTION : 0);
            const flat = values.FlatCooldownReduction ?? live(o, 'FlatCooldownReduction');
            values.CooldownMax = Math.max(MIN_COOLDOWN, values.CooldownMax * (1 - percent / 100) - flat);
        }
        const added = [...new Set(m?.tags ?? [])].filter(t => !s.tags?.includes(t));
        next.set(o, { values, tags: added.length ? [...s.tags, ...added] : s.tags, added });
    }
    return next;
}
function same(a, b) {
    if (a.size !== b.size) return false;
    for (const [o, r] of b) {
        const p = a.get(o);
        if (!p || (p.tags?.length ?? 0) !== (r.tags?.length ?? 0)) return false;
        for (const name in r.values) if (p.values[name] !== r.values[name]) return false;
    }
    return true;
}
function commit(o, { values, tags, added = [] }) {
    const s = o.ruleState;
    for (const name in values) {
        const before = live(o, name);
        if (before === values[name]) continue;
        setLive(o, name, values[name]);
        // Extra Max Ammo arrives loaded, extra Max Health arrives healed.
        const gained = values[name] - before;
        if (name === 'CooldownMax' && !isPlayer(o)) attributeChanged(o, name, gained);
        if (name === 'AmmoMax') o.ammo = Math.max(0, Math.min(o.maxAmmo, o.ammo + Math.max(0, gained)));
        if (name === 'HealthMax') o.health = Math.min(o.maxHealth, o.health + Math.max(0, gained));
    }
    for (const name in values) s.last[name] = live(o, name);
    if (o.tags && (s.auraTags.length || added.length)) {
        o.tags = tags;
        s.auraTags = added;
    }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * Which event field a trigger's Subject refers to. "When you Slow" is about the card that slowed;
 * "when one of your items is destroyed" is about the one destroyed.
 */
const subjectOf = event => event.subject ?? event.source;

function triggered(trigger, event, ctx) {
    if (trigger.type === 'Or') return trigger.Triggers.some(t => triggered(t, event, ctx));
    if (trigger.type !== event.type) return false;
    if (trigger.type === 'CardFired') return event.source === ctx.card;
    if (trigger.AttributeType && trigger.AttributeType !== event.attribute) return false;
    if (trigger.AttributeChanged && trigger.AttributeChanged !== event.attribute) return false;
    if (trigger.ChangeType && trigger.ChangeType !== (event.amount > 0 ? 'Gain' : 'Loss')) return false;
    if (trigger.CombatType === 'PVE' && !globalThis.window?.monsters?.[ctx.card.board.player.hostileTarget?.name]) return false;
    const involves = (target, who) => {
        if (!target) return true;
        if (!who) return false;
        return isPlayer(who) || /^Player/.test(target.type)
            ? resolvePlayers(target, ctx).includes(who)
            : resolve(target, ctx).includes(who);
    };
    // This trigger names the card that is listening as its Subject; the Target is what changed.
    return (trigger.type === 'CardAfterTransform' || involves(trigger.Subject, subjectOf(event)))
        && involves(trigger.Source, event.source)
        && involves(trigger.Target, isPlayer(event.target ?? {}) || !/^Player/.test(trigger.Target?.type ?? '') ? event.target : event.targetPlayer);
}

/** Abilities that respond to an event, in priority order. Prerequisites are checked here, before any of them run. */
function respondersTo(event, cards) {
    const found = [];
    for (const card of cards) {
        for (const ability of card.ruleState?.abilities ?? []) {
            const ctx = {
                card, source: event.source, target: event.target, amount: event.amount, event: event.type,
                destroyed: event.destroyed,
            };
            if (triggered(ability.Trigger, event, ctx) && allowed(ability, ctx)) found.push({ ability, ctx });
        }
    }
    const rank = a => PRIORITY[a.ability.Priority ?? 'Medium'];
    return found.sort((a, b) => rank(b) - rank(a));
}

/** Cards that can react: everything in play, plus the card being destroyed ("when this is destroyed"). */
function listeners(event, board) {
    const cards = boardsOf(board).flatMap(cardsOf);
    return event.destroyed && !cards.includes(event.destroyed) ? [...cards, event.destroyed] : cards;
}

function runNow(event, board, cards = listeners(event, board)) {
    for (const r of respondersTo(event, cards)) run(r.ability, r.ctx);
}

/** Queues an event. Reactions run once the current item has finished acting; see flush(). */
function emit(board, event) {
    const battle = board?.player?.battle;
    if (!battle || !board.inCombat) return;
    (battle.ruleQueue ??= []).push({ event, board });
}

function flush(battle) {
    if (!battle || battle.ruleFlushing || !battle.ruleQueue?.length) return;
    battle.ruleFlushing = true;
    try {
        let runs = 0;
        // Anything left over carries on next tick.
        while (battle.ruleQueue.length && runs < MAX_RUNS_PER_FLUSH) {
            const { event, board } = battle.ruleQueue.shift();
            for (const r of respondersTo(event, listeners(event, board))) {
                if (r.ctx.card.isDestroyed && r.ctx.card !== event.destroyed) continue;
                run(r.ability, r.ctx);
                runs++;
            }
        }
    } finally {
        battle.ruleFlushing = false;
    }
}

function run(ability, ctx) {
    const { card } = ctx;
    const board = card.board;
    if (!board) return;
    // Only an item's own use can crit; reactions can't.
    const couldCrit = board.critPossible;
    if (ctx.event !== 'CardFired') board.critPossible = false;
    try {
        perform(ability.Action, ctx);
    } finally {
        board.critPossible = couldCrit;
    }
    refresh(board);
}

function perform(action, ctx) {
    if (action.Cost && !pay(action.Cost, ctx)) return;
    const act = ACTIONS[action.type];
    if (act) act(action, ctx);
    else unknown('action', action.type);
}

function pay(cost, ctx) {
    const player = ctx.card.board.player;
    if (cost.type !== 'CostPlayerAttribute') return unknown('cost', cost.type) ?? false;
    let price = value(cost.Value, ctx);
    if (cost.PlayerAttributeType === 'Tempo') {
        price = Math.max(0, Math.round((price - attr(ctx.card, 'FlatTempoCostReduction')) * (1 - attr(ctx.card, 'PercentTempoCostReduction') / 100)));
    }
    if (attr(player, cost.PlayerAttributeType) < price) return false;
    if (price > 0) changePlayer(player, cost.PlayerAttributeType, -price);
    return true;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const log = (card, text) => battleOf(card)?.log(text);

/** The cards an action applies to. Random targets pick TargetCount, else the card's own "...Targets" number, else 1. */
function chosen(action, ctx, countAttribute, cards = resolve(action.Target, ctx)) {
    const kind = action.Target?.type;
    if (action.TargetCount === undefined && kind !== 'Random' && kind !== 'XMost') return cards;
    const n = action.TargetCount !== undefined
        ? value(action.TargetCount, ctx)
        : (kind === 'Random' && countAttribute && attr(ctx.card, countAttribute)) || 1;
    if (cards.length <= n) return cards;
    return kind === 'XMost' ? cards.slice(0, n) : battleOf(ctx.card).pickRandom(cards, n);
}

const amountOf = (action, ctx, attribute) =>
    action.ReferenceValue !== undefined ? value(action.ReferenceValue, ctx)
        : action.Value !== undefined ? value(action.Value, ctx)
            : attr(ctx.card, attribute);

const isSelf = (player, ctx) => player === ctx.card.board.player;

function changePlayer(player, attribute, amount) {
    if (!amount) return;
    if (attribute === 'Rage') return gainRage(player, amount);
    setLive(player, attribute, live(player, attribute) + amount);
    // Properties with change listeners report themselves; see attach().
    if (!WATCHED[attribute]) emit(player.board, { type: 'PlayerAttributeChanged', subject: player, attribute, amount });
}

function gainRage(player, amount) {
    if (player.enraged && amount > 0) return;
    player.rage = Math.max(0, player.rage + amount);
    emit(player.board, { type: 'PlayerAttributeChanged', subject: player, attribute: 'Rage', amount });
    if (player.rage < player.rageMax) return;
    player.rage = 0;
    player.enraged = true;
    player.enragedUntil = player.battle.battleTimeDiff + player.enragedDurationMax;
    player.log(`${player.name} is Enraged`);
    for (const item of activeItems(player.board)) {
        item.removeFreeze(item);
        item.removeSlow();
    }
    refresh(player.board);
    emit(player.board, { type: 'PlayerEnraged', subject: player });
}

function changeCard(card, attribute, amount, ctx) {
    if (!amount) return;
    switch (attribute) {
        case 'Freeze':
        case 'Slow':
        case 'Haste':
            if (amount > 0) card[`apply${attribute}`](amount / 1000);
            else if (live(card, attribute) + amount > 0) setLive(card, attribute, live(card, attribute) + amount);
            else if (attribute === 'Freeze') card.removeFreeze(ctx.card);
            else if (attribute === 'Slow') card.removeSlow();
            else card.hasteTimeRemaining = 0;
            break;
        case 'Ammo':
            card.ammo = Math.max(0, Math.min(card.maxAmmo, card.ammo + amount));
            break;
        case 'AmmoMax':
            card.maxAmmo += amount;
            card.ammo = Math.max(0, Math.min(card.maxAmmo, card.ammo + Math.max(0, amount)));
            break;
        case 'Multicast':
            if (card.cooldown > 0) card.multicast = Math.max(0, card.multicast + amount);
            break;
        case 'PercentCooldownReduction':
        case 'FlatCooldownReduction':
            track(card, 'CooldownMax');
            // falls through
        default:
            setLive(card, attribute, live(card, attribute) + amount);
    }
    // applySlow() and friends report their own changes.
    if (!(amount > 0 && ['Freeze', 'Slow', 'Haste'].includes(attribute))) attributeChanged(card, attribute, amount);
    if (LABELS[attribute]) {
        log(ctx.card, `${nameOf(card)} ${amount > 0 ? 'gained' : 'lost'} ${+Math.abs(amount).toFixed(1)} ${LABELS[attribute]} from ${nameOf(ctx.card)}`);
    }
}

function attributeChanged(card, attribute, amount) {
    emit(card.board, { type: 'CardAttributeChanged', subject: card, source: card, attribute, amount });
}

function change(now, action, v) {
    if (action.Operation === 'Subtract') return -v;
    if (action.Operation === 'Multiply') return now * v - now;
    return v;
}

/** Undoes a change after a timed effect ("for 3 seconds") ends. */
function expire(duration, ctx, undo) {
    if (duration?.type !== 'CombatDuration') return;
    const battle = battleOf(ctx.card);
    (battle.ruleTimers ??= []).push({ at: battle.battleTimeDiff + duration.DurationInMs, undo });
}

function setFlying(card, flying, ctx) {
    if (!!card.flying === flying) return;
    card.flying = flying; // Item reports the change through flyingChanged()
    log(ctx.card, `${nameOf(card)} ${flying ? 'started' : 'stopped'} Flying`);
}

function flyingChanged(card, now, before) {
    if (!!now === !!before) return;
    const about = { subject: card, source: card, target: card };
    emit(card.board, { ...about, type: now ? 'CardStartedFlying' : 'CardStoppedFlying' });
    emit(card.board, { ...about, type: 'CardAttributeChanged', attribute: 'Flying', amount: now ? 1 : -1 });
}
const flyingAction = next => (a, ctx) => chosen(a, ctx, 'FlyingTargets').forEach(c => setFlying(c, next(c), ctx));

function forEachPlayer(own, other) {
    return (attribute) => (a, ctx) => {
        const amount = amountOf(a, ctx, attribute);
        if (!(amount > 0)) return;
        for (const p of resolvePlayers(a.Target, ctx)) (isSelf(p, ctx) ? own : other)(ctx.card, amount, p);
    };
}

const destroy = (a, ctx) => chosen(a, ctx, a.type === 'Destroy' ? 'DestroyTargets' : 'DisableTargets').forEach(c => c.destroy(ctx.card));

const ACTIONS = {
    And: (a, ctx) => a.Actions.forEach(x => perform(x, ctx)),

    PlayerDamage: forEachPlayer((c, n, p) => c.dealDamage(n, p), (c, n, p) => c.dealDamage(n, p))('DamageAmount'),
    PlayerHeal: forEachPlayer((c, n) => c.applyHeal({ amount: n }), (c, n, p) => p.heal({ amount: n, source: c }))('HealAmount'),
    PlayerShieldApply: forEachPlayer((c, n) => c.applyShield({ amount: n }), (c, n, p) => p.applyShield(n))('ShieldApplyAmount'),
    PlayerBurnApply: forEachPlayer((c, n) => c.applyBurn({ burnAmount: n, selfTarget: true }), (c, n) => c.applyBurn({ burnAmount: n }))('BurnApplyAmount'),
    PlayerPoisonApply: forEachPlayer((c, n) => c.applyPoison({ amount: n, selfTarget: true }), (c, n) => c.applyPoison({ amount: n }))('PoisonApplyAmount'),
    PlayerRegenApply: forEachPlayer((c, n) => c.applyRegeneration({ amount: n }), (c, n, p) => p.gainRegen(n, c))('RegenApplyAmount'),
    PlayerRageApply: forEachPlayer((c, n, p) => gainRage(p, n), (c, n, p) => gainRage(p, n))('RageApplyAmount'),
    PlayerTempoApply: forEachPlayer((c, n, p) => changePlayer(p, 'Tempo', n), (c, n, p) => changePlayer(p, 'Tempo', n))('TempoApplyAmount'),
    PlayerBurnRemove: (a, ctx) => resolvePlayers(a.Target, ctx).forEach(p => { p.burn = Math.max(0, p.burn - amountOf(a, ctx, 'BurnRemoveAmount')); }),
    PlayerPoisonRemove: (a, ctx) => resolvePlayers(a.Target, ctx).forEach(p => { p.poison = Math.max(0, p.poison - amountOf(a, ctx, 'PoisonRemoveAmount')); }),
    PlayerReviveHeal: (a, ctx) => resolvePlayers(a.Target, ctx).forEach(p => {
        p.health = Math.min(p.maxHealth, Math.max(0, p.health) + amountOf(a, ctx, 'HealAmount'));
        log(ctx.card, `${nameOf(ctx.card)} saved ${p.name}, who is back to ${p.health.toFixed(0)} health`);
    }),
    PlayerModifyAttribute: (a, ctx) => resolvePlayers(a.Target, ctx).forEach(p => {
        const amount = change(live(p, a.AttributeType), a, value(a.Value, ctx));
        changePlayer(p, a.AttributeType, amount);
        if (a.AttributeType === 'HealthMax') p.health = Math.min(p.maxHealth, p.health + Math.max(0, amount));
        expire(a.Duration, ctx, () => changePlayer(p, a.AttributeType, -amount));
    }),

    ModifyAttribute: (a, ctx) => {
        let v = value(a.Value, ctx);
        if (a.AttributeType === 'DamageAmount' && ctx.card.damageBonus) v += ctx.card.damageBonus; // set in the item editor
        for (const card of chosen(a, ctx)) {
            const amount = change(live(card, a.AttributeType), a, v);
            changeCard(card, a.AttributeType, amount, ctx);
            expire(a.Duration, ctx, () => changeCard(card, a.AttributeType, -amount, ctx));
        }
    },
    Charge: (a, ctx) => {
        const seconds = amountOf(a, ctx, 'ChargeAmount') / 1000;
        for (const c of chosen(a, ctx, 'ChargeTargets')) {
            if (!(c.cooldown > 0)) continue;
            c.pendingCharges.push({ seconds, source: ctx.card });
            emit(c.board, { type: 'CardCharged', subject: c, source: ctx.card, target: c, amount: seconds * 1000 });
        }
    },
    Haste: (a, ctx) => chosen(a, ctx, 'HasteTargets').forEach(c => ctx.card.applyHasteTo(c)),
    Slow: (a, ctx) => chosen(a, ctx, 'SlowTargets').forEach(c => c.cooldown > 0 && ctx.card.applySlowTo(c)),
    Freeze: (a, ctx) => chosen(a, ctx, 'FreezeTargets').forEach(c => ctx.card.applyFreezeTo(c)),
    Reload: (a, ctx) => {
        for (const c of chosen(a, ctx, 'ReloadTargets')) {
            if (!c.maxAmmo) continue;
            const amount = attr(ctx.card, 'ReloadAmount');
            if (amount && c.ammo + amount < c.maxAmmo) c.gain(amount, 'ammo', ctx.card);
            else c.reload(ctx.card);
        }
    },
    FlyingStart: flyingAction(() => true),
    FlyingStop: flyingAction(() => false),
    FlyingToggle: flyingAction(c => !c.flying),
    // "Disable" is destroyed for the fight, "Destroy" for the run. Same thing here.
    Disable: destroy,
    Destroy: destroy,
    Repair: (a, ctx) => {
        const broken = resolve(a.Target, { ...ctx, card: ctx.card });
        const pool = /^(Random|Section|Positional)$/.test(a.Target.type)
            ? filterCards(ctx.card.board.items.filter(i => i.isDestroyed && i !== ctx.card), a.Target.Conditions, ctx)
            : broken.filter(i => i.isDestroyed);
        chosen(a, ctx, null, pool).forEach(c => c.repair(ctx.card));
    },
    ForceUse: (a, ctx) => chosen(a, ctx, 'ForceUseTargets').forEach(c => {
        if (c.isDestroyed || (c.maxAmmo && c.ammo <= 0)) return;
        c.board.critPossible = true; // a forced use is still a use, so it can crit
        c.use();
    }),
    Enchant: (a, ctx) => chosen(a, ctx, 'EnchantTargets').forEach(c => enchant(c, a.Enchantment, ctx)),
    EnchantRandom: (a, ctx) => {
        const options = a.Enchantments.map(e => e.Enchantment ?? e);
        for (const c of chosen(a, ctx, 'EnchantTargets')) {
            const able = options.filter(e => c.enchants?.[e]);
            if (able.length) enchant(c, battleOf(ctx.card).pickRandom(able), ctx);
        }
    },
    EnchantRemove: (a, ctx) => chosen(a, ctx, 'EnchantRemoveTargets').forEach(removeEnchant),
    Upgrade: (a, ctx) => chosen(a, ctx, 'UpgradeTargets').forEach(c => upgrade(c, a.UpgradeToTier)),
    Transform: (a, ctx) => chosen(a, ctx, 'TransformTargets').forEach(c => transform(c, a.SpawnContext, ctx)),
    MirrorTransform: (a, ctx) => resolve(a.Target, ctx).forEach(c => transform(c, a.SpawnContext, ctx, mirrored(c, a.SpawnContext, ctx))),
    TransformDestroyed: (a, ctx) => chosen(a, ctx, 'TransformTargets').forEach(c => transform(c, a.SpawnContext, ctx)),
    AddTagsList: (a, ctx) => chosen(a, ctx).forEach(c => addTags(c, a.Tags)),
    AddTagsRandom: (a, ctx) => {
        for (const c of chosen(a, ctx)) {
            const options = a.Tags.filter(t => !hasTag(c, t));
            if (options.length) addTags(c, battleOf(ctx.card).pickRandom(options, value(a.Value, ctx) || 1));
        }
    },
    AddTagsBySource: (a, ctx) => {
        const tags = resolve(a.Source, ctx).flatMap(c => tagsOf(c).filter(t => TYPE_TAGS.has(t)));
        resolve(a.Target, ctx).forEach(c => addTags(c, tags));
    },
    BeginSandstorm: (a, ctx) => {
        const battle = battleOf(ctx.card);
        if (!battle.sandstormStartedTime) battle.startSandstorm();
    },
};

function addTags(card, tags) {
    card.tags = [...card.tags, ...tags.filter(t => !card.tags.includes(t))];
}

// ---------------------------------------------------------------------------
// Changing cards during a fight
// ---------------------------------------------------------------------------

function enchant(card, name, ctx) {
    if (card.enchant || !card.enchants?.[name]) return;
    card.addTemporaryEnchant(name);
    log(ctx.card, `${nameOf(ctx.card)} enchanted ${nameOf(card)}`);
    emit(card.board, { type: 'CardEnchanted', subject: card, source: ctx.card, target: card });
}

function removeEnchant(card) {
    const rules = card.rules?.enchants?.[card.enchant];
    if (!rules) return;
    card.ruleState.abilities = card.ruleState.abilities.filter(a => a.from !== 'enchant');
    card.ruleState.auras = card.ruleState.auras.filter(a => a.from !== 'enchant');
    card.tags = card.tags.filter(t => t !== 'Enchanted' && !(rules.tags ?? []).includes(t));
    card.enchant = null;
}

/** Adds an enchantment's own attributes and rules. Item.addTemporaryEnchant() calls this mid-fight. */
function installEnchant(item) {
    const rules = item.rules?.enchants?.[item.enchant];
    if (!rules) return false;
    stateOf(item);
    addRules(item, rules, 'enchant');
    return true;
}

/** Raises a card's tier for the fight, keeping whatever it gained so far. */
function upgrade(card, toTier) {
    const from = TIERS.indexOf(tierName(card));
    const to = toTier ? TIERS.indexOf(toTier) : from + 1;
    if (to <= from || to > 3 || !card.rules?.tiers?.[TIERS[to]]) return;
    const before = attributesAt(card.rules, from);
    const after = attributesAt(card.rules, to);
    card.tier = to;
    card.rarity = TIERS[to];
    card.element?.classList.remove(...TIERS);
    card.element?.classList.add(TIERS[to]);
    for (const name in after) {
        const gained = after[name] - (before[name] ?? 0);
        if (!gained) continue;
        if (name in card.ruleState.base) {
            card.ruleState.base[name] += gained; // e.g. a Cooldown that auras are already reducing
        } else setLive(card, name, live(card, name) + gained);
    }
    const s = card.ruleState;
    const keep = r => r.from !== 'card';
    s.abilities = [...rulesAt(card.rules, to, 'abilities'), ...s.abilities.filter(keep)];
    s.auras = [...rulesAt(card.rules, to, 'auras'), ...s.auras.filter(keep)];
}

const CONSTRAINTS = {
    ConstraintAnd: (c, d) => c.Constraints.every(x => constrained(x, d)),
    ConstraintOr: (c, d) => c.Constraints.some(x => constrained(x, d)),
    ConstraintCardType: (c, d) => c.Types.includes(d.cooldown === undefined && d.tags.includes('Skill') ? 'Skill' : 'Item'),
    ConstraintTag: (c, d) => c.Tags.some(t => d.tags.includes(t)),
    ConstraintHiddenTag: (c, d) => c.HiddenTags.some(t => d.tags.includes(t)),
    ConstraintHero: (c, d) => c.Heroes.some(t => d.tags.includes(t)),
    ConstraintSize: (c, d) => c.Sizes.some(t => d.tags.includes(t)),
    ConstraintTier: (c, d) => c.Tiers.includes(TIERS[d.tier]),
    ConstraintEnchantmentEligible: (c, d) => c.Enchantments.some(e => d.enchants?.[e]),
};
function constrained(c, data) {
    const test = CONSTRAINTS[c.type];
    if (!test) return unknown('constraint', c.type) ?? false;
    return test(c, data) !== !!c.IsNot;
}

/** Items a spawn query can produce. */
function spawnPool(query, ctx, original) {
    const everything = Object.values(globalThis.window?.items ?? globalThis.items ?? {}).filter(d => d.rules);
    const sameSize = query.Behaviors?.some(b => b.type === 'SpawnBehaviorInheritSize' && b.Inherits);
    const pools = query.Groups.map(g => everything.filter(d => (g.Filters ?? []).every(f => {
        if (f.type === 'SpawnFilterIdList') return f.Ids.includes(d.cardId);
        if (f.type === 'SpawnFilterQuery') return constrained(f.Constraints, d);
        if (f.type === 'SpawnFilterTarget') return resolve(f.Target, ctx).some(c => c.cardId === d.cardId);
        return unknown('spawn filter', f.type) ?? false;
    }) && (!sameSize || d.tags.includes(['Small', 'Medium', 'Large'][original.size - 1])))).filter(p => p.length);
    return pools[0] ?? [];
}

/** The items a Mirror copies, as built: same tier, enchantment and bonuses. Mirror's own enchantment wins. */
function mirrored(card, query, ctx) {
    const targets = query.Groups.flatMap(g => g.Filters.flatMap(f => resolve(f.Target, ctx))).filter(c => c !== card);
    return targets.map(c => {
        const data = structuredClone(c.startItemData);
        data.tier = c.tier;
        if (card.enchant && c.enchants?.[card.enchant]) data.enchant = card.enchant;
        return data;
    });
}

function transform(card, query, ctx, copyOf) {
    const pool = copyOf ?? spawnPool(query, ctx, card);
    const battle = battleOf(ctx.card);
    if (!pool.length || card.rarity === 'Legendary' || !card.board) return;
    const keepEnchant = !query.Behaviors?.some(b => b.type === 'SpawnBehaviorInheritEnchantment' && !b.Inherits);
    const count = value(query.Limit ?? 1, ctx) || 1;
    const board = card.board;
    let room = card.size;
    const copies = [];
    for (let i = 0; i < count; i++) {
        const fitting = pool.filter(d => card.constructor.sizeOf(d) <= room);
        if (!fitting.length) break;
        const data = structuredClone(battle.pickRandom(fitting));
        if (!copyOf) data.tier = Math.max(data.tier, TIERS.indexOf(tierName(card)));
        if (!copyOf && keepEnchant && card.enchant && data.enchants?.[card.enchant]) data.enchant = card.enchant;
        delete data.rarity;
        const copy = new card.constructor(data, board);
        copy.setIndex(card.startIndex + card.size - room);
        room -= copy.size;
        copies.push(copy);
    }
    if (!copies.length) return;

    board.items = board.items.filter(i => i !== card);
    card.element.style.display = 'none';
    copies.forEach(copy => {
        copy.setup();
        if (copy.progressBar) copy.progressBar.style.display = 'block';
        log(ctx.card, `${nameOf(card)} transformed into ${nameOf(copy)} by ${nameOf(ctx.card)}`);
    });
    (board.ruleTransforms ??= []).push({ card, copies });
    copies.forEach(copy => {
        board.transformTriggers.forEach(f => f(card, copy));
        for (const type of ['CardTransformed', 'CardAfterTransform']) emit(board, { type, subject: copy, source: ctx.card, target: copy });
    });
}

/** Puts transformed items back when the board resets. */
function undoTransforms(board) {
    for (const { card, copies } of (board.ruleTransforms ?? []).reverse()) {
        copies.forEach(c => c.element.remove());
        if (board.items.some(i => copies.includes(i))) board.items = [...board.items.filter(i => !copies.includes(i)), card];
        card.element.style.display = '';
    }
    board.ruleTransforms = [];
    board.sortItems?.();
}

// ---------------------------------------------------------------------------
// Installing a card's rules
// ---------------------------------------------------------------------------

/** Tiers only list what changes, so add them up from the lowest. */
function attributesAt(rules, tier) {
    const known = TIERS.filter(t => rules.tiers[t]);
    const upTo = known.filter(t => TIERS.indexOf(t) <= tier);
    return Object.assign({}, ...(upTo.length ? upTo : known.slice(0, 1)).map(t => rules.tiers[t].attributes));
}
function rulesAt(rules, tier, kind) {
    const known = TIERS.filter(t => rules.tiers[t]);
    const name = known.filter(t => TIERS.indexOf(t) <= tier).at(-1) ?? known[0];
    const ids = rules.tiers[name][kind];
    return Object.entries(rules[kind] ?? {}).filter(([id]) => !ids || ids.includes(id)).map(([, r]) => ({ ...r, from: 'card' }));
}

function addRules(item, rules, from) {
    const s = item.ruleState;
    const tier = Math.max(0, TIERS.indexOf(tierName(item)));
    setAttributes(item, { ...rules.attributes, ...(rules.tiers && attributesAt(rules, tier)) }, true);
    s.abilities.push(...Object.values(rules.abilities ?? {}).map(r => ({ ...r, from })));
    s.auras.push(...Object.values(rules.auras ?? {}).map(r => ({ ...r, from })));
    if (rules.tags) addTags(item, rules.tags);
}

function setAttributes(item, attributes, replace = false) {
    for (const [name, v] of Object.entries(attributes)) {
        if (CARD_PROPS[name]) {
            if (SET_BY_RESET.has(name)) continue;
            const bonus = replace ? 0 : live(item, name); // edits made on the site are extra
            setLive(item, name, bonus + v);
        } else item.ruleAttrs[name] = v;
    }
}

const normalized = text => (text ?? []).map(t => t.replace(/Properties/i, 'Property items').replace(/property items/i, 'property items')).join('\n');

/** False when someone edited the card's text: their version is then parsed the old way. */
function textIsOriginal(item) {
    const library = item.isSkill ? globalThis.window?.skills ?? globalThis.skills : globalThis.window?.items ?? globalThis.items;
    const original = library?.[item.nameWithoutEnchant];
    return !original || normalized(original.text) === normalized(item.text);
}

/** Sets up a card from its rules. Returns false if it has none, so the caller can parse its text. */
function install(item) {
    if (!item.rules || !item.board || !textIsOriginal(item)) return false;
    const { rules } = item;
    const tier = Math.max(0, TIERS.indexOf(tierName(item)));
    item.ruleState = null;
    item.ruleAttrs = {};
    const s = stateOf(item);

    const { SellPrice, DamageCrit, ...attributes } = attributesAt(rules, tier);
    setAttributes(item, attributes);
    const usual = [1, 2, 4, 8, 12][tier] * item.size;
    if (SellPrice !== undefined && SellPrice !== usual) item.value += SellPrice - usual;
    s.abilities = rulesAt(rules, tier, 'abilities');
    s.auras = rulesAt(rules, tier, 'auras');

    (rules.quests ?? []).forEach((quest, i) => {
        const goal = Object.keys(item.quests ?? {})[i];
        if (goal && item[`quest_${i + 1}`] >= parseInt(goal.match(/\d+/)?.[0])) addRules(item, quest, 'quest');
    });
    if (item.enchant && !installEnchant(item) && item.enchant !== 'Radiant' && item.enchants?.[item.enchant]) {
        item.setupTextFunctions(item.enchants[item.enchant]);
    }

    // Values for this copy of the card: a monster's item, or counters the tracker mod recorded.
    for (const [name, v] of Object.entries(item.attributes ?? {})) setLive(item, name, v);
    for (const name of Object.keys(item)) if (/^Custom_\d+$/.test(name) && !isNaN(item[name])) item.ruleAttrs[name] = +item[name];

    if (item.cooldown > 0) track(item, 'CooldownMax');
    item.priority = Math.max(0, ...s.abilities.filter(a => a.Trigger.type === 'CardFired').map(a => PRIORITY[a.Priority ?? 'Medium']));
    return true;
}

// Player properties that notify when they change (setupChangeListeners in utils.js).
const WATCHED = {
    Health: 'health', HealthMax: 'maxHealth', HealthRegen: 'regen', Shield: 'shield', Burn: 'burn', Poison: 'poison',
    Gold: 'gold', Income: 'income',
};

function resetPlayer(player) {
    Object.assign(player, {
        ruleState: null, ruleAttrs: {}, rage: 0, rageMax: player.startPlayerData?.rageMax ?? 100, enragedDurationMax: 5000,
        enraged: false, enragedUntil: 0, tempo: 0, usesTempo: false,
    });
}

/** "The first time you would be defeated, Heal and destroy this": both halves share one once-per-fight check. */
function died(player) {
    const { board } = player;
    const event = { type: 'PlayerDied', subject: player };
    const found = respondersTo(event, listeners(event, board));
    const after = found.filter(r => r.ability.Action.type === 'PlayerReviveHeal')
        .flatMap(({ ctx: { card } }) => respondersTo({ type: 'CardPerformedHeal', source: card, target: player, targetPlayer: player }, [card]));
    for (const r of [...found, ...after]) run(r.ability, r.ctx);
}

/** Call after a board's cards are set up. */
function attach(board) {
    const player = board.player;
    if (!player || board.options?.isBackpack || board.isBackpack) return;
    for (const [attribute, prop] of Object.entries(WATCHED)) {
        player[`${prop}Changed`]?.((now, before) => {
            if (now !== before) emit(board, { type: 'PlayerAttributeChanged', subject: player, attribute, amount: now - before });
        }, 'rules');
    }
    player.dieTriggers?.set('rules', () => died(player));
    player.usesTempo = cardsOf(board).some(c => c.tags.includes('Tempo') || c.tags.includes('TempoReference'));
    refresh(board);
}

/** Runs once per battle tick, before items charge. */
function tick(battle) {
    const now = battle.battleTimeDiff;
    const due = (battle.ruleTimers ?? []).filter(t => t.at <= now);
    if (due.length) {
        battle.ruleTimers = battle.ruleTimers.filter(t => t.at > now);
        due.forEach(t => t.undo());
    }
    for (const player of battle.players) {
        if (player.enraged && now >= player.enragedUntil) {
            player.enraged = false;
            player.log(`${player.name} is no longer Enraged`);
            emit(player.board, { type: 'PlayerEnrageEnded', subject: player });
        }
        if (player.usesTempo && now > 0 && now % 1000 === 0) changePlayer(player, 'Tempo', 1);
    }
    refresh(battle.players[0].board);
}

function resetBattle(battle) {
    battle.ruleQueue = [];
    battle.ruleTimers = [];
    battle.ruleFlushing = false;
}

export const RuleEngine = {
    unsupported: new Set(),
    install, installEnchant, attach, refresh, emit, attributeChanged, flyingChanged, flush, tick, resetBattle, resetPlayer, undoTransforms, runNow, attr,
    /** An item was used: run its own abilities, then tell everyone. */
    fired(item) {
        if (item.ruleState) runNow({ type: 'CardFired', source: item }, item.board, [item]);
        emit(item.board, { type: 'ItemUsed', source: item });
    },
    /** A card did something to a player or card: "when you Slow", "when you Burn", ... */
    performed(card, what, target, amount) {
        const targetPlayer = isPlayer(target) ? target : target.board?.player;
        emit(card.board, { type: `CardPerformed${what}`, source: card, target, targetPlayer, amount });
    },
    /** Radiant and similar: does this card ignore Freeze, Slow or Destroy? */
    isImmune(item, kind) {
        if (!item.ruleState || !item.rules) return item.enchant === 'Radiant';
        return kind === 'Destroy' ? attr(item, 'DestroyImmunity') > 0 : attr(item, `Percent${kind}Reduction`) >= 100;
    },
    /** How much of a Freeze or Slow gets through, from 0 to 1. */
    share: (item, kind) => 1 - Math.min(100, Math.max(0, attr(item, `Percent${kind}Reduction`))) / 100,
    handles: { ACTIONS, CONDITIONS, EXTREMES, VALUES, TARGETS, SECTIONS, POSITIONS, PREREQUISITES, OPERATIONS, CONSTRAINTS },
};
