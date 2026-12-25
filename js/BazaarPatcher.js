import { ItemFunction } from './ItemFunction.js';
// Additions to the game data: old names and community items. To change a card from the game,
// edit its file in data/ instead.
export class BazaarPatcher {
    static customSetupFunctions = new Map();
    static apply() {
        const items = window.items || {};
        // Names that saved boards still use.
        const aliases = {
            "Vanessa's Amulet": "Korxena Crest",
            "C.O.R.A.": "C.O.R.A",
            "[Jungle Expedition] Temple Expedition Ticket": "Temple Expedition Ticket",
            "[Crash Site Expedition] Crash Site Expedition Ticket": "Crash Site Ticket",
        };
        for(const [oldName, name] of Object.entries(aliases)) {
            // Not enumerable, so the item lists only show the current name.
            if(items[name] && !items[oldName]) Object.defineProperty(items, oldName, {value: items[name], enumerable: false});
        }

        //community items

        items["DBG-BZZ3R"] = {
            name: "DBG-BZZ3R",
            text: ["Transform into a random bug."],
            tags: ["Small","Community"],
            tier: 4,
            cooldown: 1,
            "enchants": {
                "Heavy": "...and Enchant the transformation with Heavy if able.",
                "Icy": "...and Enchant the transformation with Icy if able.",
                "Turbo": "...and Enchant the transformation with Turbo if able.",
                "Shielded": "...and Enchant the transformation with Shielded if able.",
                "Restorative": "...and Enchant the transformation with Restorative if able.",
                "Toxic": "...and Enchant the transformation with Toxic if able.",
                "Fiery": "...and Enchant the transformation with Fiery if able.",
                "Shiny": "...and Enchant the transformation with Shiny if able.",
                "Deadly": "...and Enchant the transformation with Deadly if able.",
                "Radiant": "...and Enchant the transformation with Radiant if able.",
                "Obsidian": "...and Enchant the transformation with Obsidian if able."
            },
        }
        ItemFunction.items.set("DBG-BZZ3R",(item)=>{
            item.triggerFunctions.push(()=>{
                const newItemData = structuredClone(
                    items[
                        item.pickRandom(["RED-F1R3FLY","YLW-M4NT1S","GRN-W4SP","BLU-B33TL3","BLK-SP1D3R"])
                    ]);
                newItemData.enchant = item.enchant;
                newItemData.tier = item.tier;
                item.transformInto(newItemData);
            });
        });
    }
}
