// Runs real fights without a page: real Board, Item, Skill, Player and Battle, no DOM elements to draw on.
import { items } from '../../items.js';
import { skills } from '../../skills.js';
import { monsters } from '../../monsters.js';

// Small seeded generator with the interface of the seedrandom script the page loads.
Math.seedrandom = function (seed) {
    let a = [...String(seed)].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), a | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};
globalThis.structuredClone ??= o => JSON.parse(JSON.stringify(o));
Object.assign(globalThis, { items, skills, monsters });
Object.assign(window, { items, skills, monsters });

const { Item } = await import('../../js/Item.js');
const { Board } = await import('../../js/Board.js');
const { Player } = await import('../../js/Player.js');
const { Battle } = await import('../../js/Battle.js');
const { RuleEngine } = await import('../../js/rules/RuleEngine.js');
export { items, skills, monsters, Item, Board, Player, Battle, RuleEngine };

// Redrawing badges in a fake DOM takes 95% of a fight's time and tests nothing here.
Item.prototype.updateTriggerValuesElement = () => {};
Item.prototype.updateProgressBar = () => {};

let n = 0;
/** side: { items: ['Cutlass', {name, tier, enchant}], skills: [...], player: {maxHealth, ...} } */
function newPlayer(player = {}) {
    const p = new Player({ name: `P${n}`, ...player });
    const board = new Board(`arena-${n++}`, p, { editable: false, skills: false });
    p.board = board;
    Board.boards.delete(board.boardId); // a page has a few boards; tests make thousands
    return p;
}

function fill({ board }, { items: cards = [], skills: learned = [] }) {
    let at = 0;
    for (const c of cards) {
        const { name, tier = 0, ...rest } = typeof c === 'string' ? { name: c } : c;
        const data = structuredClone(items[name]);
        const item = new Item({ ...data, ...rest, name, tier: Math.max(tier, data.tier) }, board);
        item.setIndex(at);
        at += item.size;
    }
    for (const c of learned) {
        const { name, tier = 0 } = typeof c === 'string' ? { name: c } : c;
        board.skillsElement = document.createElement('div');
        board.addSkill(name, { tier: Math.max(tier, skills[name].tier) });
    }
}

export function arena(mine, theirs = {}, seed = 'seed') {
    const me = newPlayer(mine.player), foe = newPlayer(theirs.player);
    me.hostileTarget = foe;
    foe.hostileTarget = me;
    const result = { me, foe, winner: undefined };
    const battle = new Battle([foe, me], w => { result.winner = w; }, null, 100, seed);
    fill(me, mine);
    fill(foe, theirs);
    result.battle = battle;
    result.start = () => {
        battle.startBattle();
        clearInterval(battle.battleInterval);
        return result;
    };
    result.run = seconds => {
        const end = battle.battleTimeDiff + seconds * 1000;
        while (battle.battleTimeDiff < end && result.winner === undefined) battle.battleFunction();
        return result;
    };
    result.item = i => me.board.items[i];
    return result;
}
