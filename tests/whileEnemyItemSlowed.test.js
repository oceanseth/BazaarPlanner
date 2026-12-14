// Regression test: Cutlass "While an enemy item is Slowed, this has +100% Crit Chance."
// used to be split on its comma by the generic parser, which dropped the condition and
// gave Cutlass +100% Crit Chance permanently.
global.structuredClone = obj => JSON.parse(JSON.stringify(obj));
global.log = () => {};

const { setupChangeListeners } = await import('../js/utils.js');

function makeBoard() {
    const board = {
        addItem: () => {},
        updateIncomeElement: () => {},
        updateHealthElement: () => {},
        items: [],
        activeItems: [],
        options: { editable: true },
        uniqueTypeTags: [],
    };
    [
        'itemTriggers', 'hasteTriggers', 'slowTriggers', 'burnTriggers', 'poisonTriggers',
        'shieldTriggers', 'critTriggers', 'regenTriggers', 'freezeTriggers',
        'shieldValuesChangedTriggers', 'itemValuesChangedTriggers', 'startOfFightTriggers',
        'itemDestroyedTriggers', 'transformTriggers', 'reloadTriggers',
    ].forEach(k => board[k] = new Map());
    // Real change listeners, so setting hasSlowedItem notifies subscribers like in the game.
    setupChangeListeners(board, ['hasSlowedItem', 'hasHastedItem', 'hasFrozenItem', 'inCombat']);
    board.player = {
        board,
        battle: { log: () => {}, battleRandom: () => {}, pickRandom: () => {}, sandstormTriggers: new Map(), battleIntervalSpeed: 100 },
        healthChanged: () => {}, maxHealthChanged: () => {}, shieldChanged: () => {}, goldChanged: () => {},
        poisonChanged: () => {}, regenChanged: () => {}, burnChanged: () => {}, incomeChanged: () => {},
        destroyTriggers: new Map(), overhealTriggers: new Map(), healTriggers: new Map(), itemTriggers: new Map(),
        useFriendTriggers: new Map(), useAnotherTechTriggers: new Map(), healthBelowHalfTriggers: new Map(),
        poisonTriggers: new Map(), critTriggers: new Map(), hasteTriggers: new Map(), slowTriggers: new Map(),
        burnTriggers: new Map(), dieTriggers: new Map(), lostShieldTriggers: new Map(),
        damageReduction: 0, health: 0, maxHealth: 0, burn: 0, poison: 0, shield: 0, gold: 0, income: 0,
    };
    return board;
}

const myBoard = makeBoard();
const enemyBoard = makeBoard();
myBoard.player.hostileTarget = enemyBoard.player;
enemyBoard.player.hostileTarget = myBoard.player;

await import.meta.jest.mock('../js/Board.js', () => ({
    Board: class {
        constructor() { return myBoard; }
        static resetBoards = () => {};
        static handleDragStart = () => {};
        static handleDragEnd = () => {};
        static handleTouchStart = () => {};
        static handleTouchEnd = () => {};
    }
}));

const { items } = await import('../items.js');
const { Item } = await import('../js/Item.js');
global.items = items;
global.Item = Item;

const CONDITIONAL_TEXT = "While an enemy item is Slowed, this has +100% Crit Chance.";

describe('Cutlass: While an enemy item is Slowed, this has +100% Crit Chance', () => {
    test('items.js still carries the text this test covers', () => {
        expect(items['Cutlass'].text).toContain(CONDITIONAL_TEXT);
    });

    test('crit chance only applies while an enemy item is Slowed', () => {
        const cutlass = new Item(items['Cutlass'], myBoard);
        const baseCrit = cutlass.crit || 0;
        cutlass.setupTextFunctions(CONDITIONAL_TEXT);

        // No enemy item slowed: no bonus (this was 100% before the fix).
        expect(cutlass.crit).toBe(baseCrit);

        // Slowing an item on our own board must not count.
        myBoard.hasSlowedItem = 1;
        expect(cutlass.crit).toBe(baseCrit);
        myBoard.hasSlowedItem = 0;

        // Enemy item becomes Slowed: bonus applies.
        enemyBoard.hasSlowedItem = 1;
        expect(cutlass.crit).toBe(baseCrit + 100);

        // Slow wears off: bonus is removed.
        enemyBoard.hasSlowedItem = 0;
        expect(cutlass.crit).toBe(baseCrit);
    });
});
