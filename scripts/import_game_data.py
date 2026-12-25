"""
Import items, skills and monsters from bazaardb.gg and The Bazaar's own card database.

Two sources, because neither has everything:

  * bazaardb.gg/dump.json (scripts/fetch-bazaardb.mjs): always on the newest patch. Has text,
    values and the day each monster appears. Has no cooldowns, triggers or targets.
  * GameData.db, which the game refreshes every time it starts. Has all of a card's rules.
    %USERPROFILE%/AppData/LocalLow/Tempo Storm/The Bazaar/prod/cache/GameData.db

To pick up a new patch: start the game once, then run

    npm run data:update      # fetch, import, build

Every card is compared between the two. If the game's file is older than the site, the cards that
changed get the site's text and no `rules`, so the simulator parses their text instead of running
last patch's rules. The script lists them.

This writes one JSON file per item, skill and monster under data/. Those files are the
source of truth. items.js, skills.js and monsters.js are generated from them by
`npm run data:build`; don't edit those three by hand.

Each card's `rules` are the game's own trigger/action/aura definitions, minus the parts
that can't matter in a fight. js/rules/RuleEngine.js runs them. `text` is only for display.

Standard library only. Usage: python scripts/import_game_data.py [--db PATH] [--out data]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import statistics
import sys
import tempfile
from collections import defaultdict
from datetime import date
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DUMP = ROOT / ".cache/bazaardb/dump.json"
DEFAULT_DB = Path.home() / "AppData/LocalLow/Tempo Storm/The Bazaar/prod/cache/GameData.db"
# "Hero8" in the game, "The Dragons" on the site. Tags are also CSS classes, so no spaces.
DRAGONS = "TheDragons"
TIERS = ["Bronze", "Silver", "Gold", "Diamond", "Legendary"]

# ---------------------------------------------------------------------------
# Rules: keep the game's vocabulary, drop the noise
# ---------------------------------------------------------------------------

NOISE_KEYS = {
    "VFXConfig", "TranslationKey", "MigrationData", "InternalName", "InternalDescription",
    "Id", "PreventOverride",
}
# Dropped when they hold the value the engine assumes anyway.
DEFAULTS = {
    "ExcludeSelf": False, "IncludeOrigin": False, "IsNot": False, "DefaultValue": 0.0,
    "ActiveIn": "HandOnly", "WorksIn": "Anywhere", "Priority": "Medium",
}
TYPE_PREFIXES = [
    "TTriggerOn", "TTrigger", "TAuraActionCard", "TActionCard", "TAuraAction", "TAction",
    "TTargetCard", "TTarget", "TCardConditional", "TPrerequisite", "TReferenceValue",
]
# Player conditions keep their prefix: "Attribute" would clash with the card condition.

# Triggers that can never happen during a fight.
NON_COMBAT_TRIGGERS = {
    "TTriggerOnCardSold", "TTriggerOnCardPurchased", "TTriggerOnDayStarted", "TTriggerOnHourStarted",
    "TTriggerOnEncounterSelected", "TTriggerOnEncounterCardsDealt", "TTriggerOnEncounterExited",
    "TTriggerOnEncounterEntered", "TTriggerOnFightEnded", "TTriggerOnCardSelected",
    "TTriggerOnCardUpgraded", "TTriggerOnCardQuestCompleted",
}
# Actions with no effect on a fight's outcome.
NON_COMBAT_ACTIONS = {
    "TActionGameSpawnCards", "TActionGameDealCards", "TActionGameReroll",
}
NON_COMBAT_ATTRIBUTES = {"BuyPrice", "Experience", "RerollCostModifier", "Prestige"}


def short_type(t: str) -> str:
    for p in TYPE_PREFIXES:
        if t.startswith(p) and len(t) > len(p):
            return t[len(p):]
    return t[1:] if re.match(r"T[A-Z]", t) else t


def compact(o: Any) -> Any:
    """Strip nulls, editor metadata and default values; shorten `$type` to `type`."""
    if isinstance(o, dict):
        out: dict[str, Any] = {}
        if "$type" in o:
            out["type"] = short_type(o["$type"])
        for k, v in o.items():
            if k == "$type" or v is None or (k in NOISE_KEYS and not (k == "Id" and o.get("$type") == "TCardConditionalId")):
                continue
            if k in DEFAULTS and v == DEFAULTS[k]:
                continue
            v = compact(v)
            if isinstance(v, float) and v == int(v):
                v = int(v)
            out[k] = v
        # `{type: Fixed, Value: 3}` is just 3
        if out.get("type") == "FixedValue":
            return out["Value"]
        return out
    if isinstance(o, list):
        return [compact(v) for v in o]
    return o


def trigger_types(trigger: dict) -> list[str]:
    if trigger["$type"] == "TTriggerOr":
        return [t for sub in trigger["Triggers"] for t in trigger_types(sub)]
    return [trigger["$type"]]


def combat_ability(a: dict) -> bool:
    if a.get("WorksIn") == "OutOfCombatOnly":
        return False
    if all(t in NON_COMBAT_TRIGGERS for t in trigger_types(a["Trigger"])):
        return False
    act = a["Action"]
    return act["$type"] not in NON_COMBAT_ACTIONS and act.get("AttributeType") not in NON_COMBAT_ATTRIBUTES


def combat_aura(a: dict) -> bool:
    return (
        a.get("WorksIn") != "OutOfCombatOnly"
        and a["Action"].get("AttributeType") not in NON_COMBAT_ATTRIBUTES
    )


def compact_rules(source: dict) -> dict:
    out: dict[str, Any] = {}
    abilities = {k: compact(a) for k, a in (source.get("Abilities") or {}).items() if combat_ability(a)}
    auras = {k: compact(a) for k, a in (source.get("Auras") or {}).items() if combat_aura(a)}
    if abilities:
        out["abilities"] = abilities
    if auras:
        out["auras"] = auras
    return out


# ---------------------------------------------------------------------------
# Tooltip text: turn {ability.0}, {aura.1.mod}, ... into numbers
# ---------------------------------------------------------------------------

# Which card attribute an action displays, and the divisor for its unit.
ACTION_VALUE = {
    "TActionPlayerDamage": ("DamageAmount", 1),
    "TActionPlayerHeal": ("HealAmount", 1),
    "TActionPlayerReviveHeal": ("HealAmount", 1),
    "TActionPlayerShieldApply": ("ShieldApplyAmount", 1),
    "TActionPlayerBurnApply": ("BurnApplyAmount", 1),
    "TActionPlayerPoisonApply": ("PoisonApplyAmount", 1),
    "TActionPlayerRegenApply": ("RegenApplyAmount", 1),
    "TActionPlayerRageApply": ("RageApplyAmount", 1),
    "TActionPlayerTempoApply": ("TempoApplyAmount", 1),
    "TActionPlayerBurnRemove": ("BurnRemoveAmount", 1),
    "TActionPlayerPoisonRemove": ("PoisonRemoveAmount", 1),
    "TActionCardCharge": ("ChargeAmount", 1000),
    "TActionCardHaste": ("HasteAmount", 1000),
    "TActionCardSlow": ("SlowAmount", 1000),
    "TActionCardFreeze": ("FreezeAmount", 1000),
    "TActionCardReload": ("ReloadAmount", 1),
}
ACTION_TARGETS = {
    "TActionCardCharge": "ChargeTargets", "TActionCardHaste": "HasteTargets",
    "TActionCardSlow": "SlowTargets", "TActionCardFreeze": "FreezeTargets",
    "TActionCardReload": "ReloadTargets", "TActionCardDisable": "DisableTargets",
    "TActionCardDestroy": "DestroyTargets", "TActionCardFlyingStart": "FlyingTargets",
    "TActionCardFlyingStop": "FlyingTargets", "TActionCardFlyingToggle": "FlyingTargets",
    "TActionCardEnchant": "EnchantTargets", "TActionCardEnchantRandom": "EnchantTargets",
    "TActionCardUpgrade": "UpgradeTargets", "TActionCardTransform": "TransformTargets",
    "TActionCardForceUse": "ForceUseTargets", "TActionCardEnchantRemove": "EnchantRemoveTargets",
}
MS_ATTRIBUTES = {"CooldownMax", "FlatCooldownReduction", "ChargeAmount", "HasteAmount", "SlowAmount", "FreezeAmount"}
# Newer tooltips write "gains {ability.1}" and let the UI add the keyword.
KEYWORDS = {
    "DamageAmount": "Damage", "ShieldApplyAmount": "Shield", "HealAmount": "Heal",
    "BurnApplyAmount": "Burn", "PoisonApplyAmount": "Poison", "RegenApplyAmount": "Regen",
    "CritChance": "Crit Chance", "AmmoMax": "Max Ammo", "RageApplyAmount": "Rage",
    "TempoApplyAmount": "Tempo", "SellPrice": "Value", "HealthMax": "Max Health",
    "HealthRegen": "Regen", "Income": "Income", "Multicast": "Multicast",
}

TOKEN_RE = re.compile(r"\{\s*([^{}]+?)\s*\}")


class Unresolved(Exception):
    pass


def num(v: float) -> str:
    v = round(v, 3)
    return str(int(v)) if v == int(v) else str(v)


class CardText:
    """Resolves tooltip tokens for one card, optionally with one of its enchantments."""

    def __init__(self, card: dict, enchant: Optional[dict] = None):
        self.card, self.enchant = card, enchant
        self.tiers = [t for t in TIERS if t in card["Tiers"]]
        self.attrs: dict[str, dict] = {}
        merged: dict[str, Any] = {}
        extra: dict[str, Any] = {}  # quest rewards have their own values per tier
        for t in self.tiers:
            merged = {**merged, **card["Tiers"][t]["Attributes"]}
            self.attrs[t] = dict(merged)
            if enchant:
                extra = {**extra, **(((enchant.get("Tiers") or {}).get(t) or {}).get("Attributes") or {})}
                self.attrs[t].update({**(enchant.get("Attributes") or {}), **extra})

    def find(self, kind: str, key: str) -> dict:
        for src in (self.enchant or {}, self.card):
            got = (src.get("Abilities" if kind == "ability" else "Auras") or {}).get(key)
            if got:
                return got
        # A few quest rewards point at the wrong id. If there's only one candidate, that's it.
        only = list(((self.enchant or {}).get("Abilities" if kind == "ability" else "Auras") or {}).values())
        if len(only) == 1:
            return only[0]
        raise Unresolved(f"{kind}.{key}")

    def value(self, v: Any, tier: str) -> float:
        """A value as the game shows it on an unowned card: other cards and players count as 1 unit."""
        if v is None:
            raise Unresolved("no value")
        t = v["$type"]
        if t == "TFixedValue":
            return v["Value"]
        if t in ("TReferenceValueCardAttribute", "TReferenceValueCardAttributeUnscaled"):
            target = v.get("Target")
            if target and target["$type"] != "TTargetCardSelf":
                raise Unresolved("depends on another card")
            base = self.attrs[tier].get(v["AttributeType"], v.get("DefaultValue") or 0)
            mod = v.get("Modifier")
            if mod:
                m = self.value(mod["Value"], tier)
                base = base * m if mod["ModifyMode"] == "Multiply" else base + m
                if mod.get("ShouldRound"):
                    base = round(base)
            return base
        raise Unresolved(t)

    def modifier(self, v: Any, tier: str) -> float:
        """`.mod` shows the per-unit multiplier of a reference value."""
        mod = (v or {}).get("Modifier")
        return self.value(mod["Value"], tier) if mod else 1

    def token(self, token: str, tier: str) -> tuple[float, Optional[str]]:
        for alt in token.split("??"):
            try:
                return self._token(alt.strip(), tier)
            except Unresolved as e:
                err = e
        raise err

    def _token(self, token: str, tier: str) -> tuple[float, Optional[str]]:
        attrs = self.attrs[tier]
        if token == "TempoCost":
            return attrs["TempoCost"], "Tempo"
        m = re.fullmatch(r"custom_(\d+)", token)
        if m:
            return attrs[f"Custom_{m[1]}"], None
        m = re.fullmatch(r"(ability|aura)\.(\w+)(?:\.(mod|targets?))?", token)
        if not m:
            raise Unresolved(token)
        action = self.find(m[1], m[2])["Action"]
        kind, attribute = action["$type"], action.get("AttributeType")
        if m[3] in ("target", "targets"):
            if action.get("TargetCount"):
                return self.value(action["TargetCount"], tier), None
            return attrs.get(ACTION_TARGETS.get(kind, ""), 1), None
        if kind in ACTION_VALUE:
            name, unit = ACTION_VALUE[kind]
            explicit = action.get("Value") or action.get("ReferenceValue")
            if explicit:
                try:
                    return self.value(explicit, tier) / unit, None
                except Unresolved:
                    # Scales with other cards: show the amount per card.
                    try:
                        return self.modifier(explicit, tier) / unit, None
                    except Unresolved:
                        return self.value({**explicit, "Modifier": None}, tier) / unit, None
            if attrs.get(name):
                return attrs[name] / unit, None
            # A printed 0 means an aura on the same card supplies the number.
            return self.from_own_aura(name, tier) / unit, None
        if "Value" in action:
            unit = 1000 if attribute in MS_ATTRIBUTES else 1
            v = self.modifier(action["Value"], tier) if m[3] == "mod" else self.value(action["Value"], tier)
            label = KEYWORDS.get(attribute) if action.get("Operation") != "Multiply" else None
            return v / unit, label
        if kind == "TActionGameSpawnCards":
            limit = action["SpawnContext"].get("Limit")
            groups = [g["Limit"] for g in action["SpawnContext"]["Groups"] if g.get("Limit")]
            return self.value(limit or (groups[0] if groups else None), tier), None
        raise Unresolved(token)

    def from_own_aura(self, attribute: str, tier: str) -> float:
        total, found = 0.0, False
        for src in (self.enchant or {}, self.card):
            for a in (src.get("Auras") or {}).values():
                act = a["Action"]
                if act.get("AttributeType") == attribute and act["Target"]["$type"] == "TTargetCardSelf" and act["Operation"] == "Add":
                    total, found = total + self.value(act["Value"], tier), True
        if not found and self.attrs[tier].get(attribute) is None:
            raise Unresolved(attribute)
        return total

    def shown_tiers(self, index: Optional[int]) -> list[str]:
        """Tiers this line appears on. Legendary versions of a Diamond card aren't shown separately."""
        tiers = [t for t in self.tiers if index is None or index in self.card["Tiers"][t]["TooltipIds"]]
        return [t for t in tiers if t != "Legendary"] or tiers

    def render(self, text: str, index: Optional[int] = None) -> str:
        tiers = self.shown_tiers(index)

        def sub(m: re.Match) -> str:
            try:
                got = [self.token(m[1], t) for t in tiers]
            except (Unresolved, KeyError):
                return "\0"
            values, label = [num(v) for v, _ in got], got[0][1]
            shown = values[0] if len(set(values)) == 1 else "(" + " » ".join(values) + ")"
            if label:
                after, before = text[m.end():], text[: m.start()]
                # Only add the keyword when the sentence doesn't already say it.
                said = re.match(r"\s*(%|(max )?" + re.escape(label.split()[0]) + r"|second|times|more|of\b)", after, re.I)
                if label == "Value" and "value by" in before.lower():
                    said = True
                if not said:
                    shown += ("% " if label == "Crit Chance" else " ") + label
            return shown

        out = TOKEN_RE.sub(sub, text)
        # Live counters such as "[{aura.1}]" have no value on an unowned card.
        out = re.sub(r"\s*\[([^\[\]]*\0[^\[\]]*|([^\[\]:]*: *)?\+?0%?( [^\[\]]*)?)\]", "", out)
        out = re.sub(r"(?<=:)\s*\n", " ", out.strip())
        out = re.sub(r",?\s*\n\s*", ", ", out).replace(" ,", ",")
        return re.sub(r" {2,}", " ", out).strip()


def tooltips(localized: dict) -> list[str]:
    return [(t.get("Content") or {}).get("Text") for t in (localized.get("Localization") or {}).get("Tooltips") or []]


def shown_tooltips(card: dict) -> list[tuple[int, str]]:
    """Lines players can see. Retired lines stay in the data but no tier lists them."""
    used = {i for t in card["Tiers"].values() for i in t["TooltipIds"]}
    return [(i, t) for i, t in enumerate(tooltips(card)) if t and i in used]


# ---------------------------------------------------------------------------
# Cards
# ---------------------------------------------------------------------------


def title(card: dict) -> str:
    return ((card.get("Localization") or {}).get("Title") or {}).get("Text") or card["InternalName"]


def per_tier(card: dict, attribute: str, unit: float = 1) -> Any:
    """A number, or the "(8/7/6)" form the site uses when tiers differ."""
    text = CardText(card)
    values = [text.attrs[t].get(attribute) for t in text.shown_tiers(None)]
    values = [v for v in values if v is not None]
    if not values or not any(values):
        return None
    # Some cooldowns carry a stray millisecond (8.002 s) as a tie-break.
    shown = [num(round(v / unit, 2)) for v in values]
    if len(set(shown)) > 1:
        return "(" + "/".join(shown) + ")"
    return json.loads(shown[0])


def tier_rules(card: dict) -> dict:
    """Attributes that change at each tier, plus ability/aura lists for cards that swap them by tier."""
    tiers = {t: card["Tiers"][t] for t in TIERS if t in card["Tiers"]}
    swaps = len({json.dumps([v["AbilityIds"], v["AuraIds"]]) for v in tiers.values()}) > 1
    all_ids = set(card.get("Abilities") or {}) | set(card.get("Auras") or {})
    unused = any(set(v["AbilityIds"]) | set(v["AuraIds"]) != all_ids for v in tiers.values())
    out, merged = {}, {}
    for t, v in tiers.items():
        attrs = {k: a for k, a in v["Attributes"].items() if k != "BuyPrice" and merged.get(k) != a}
        merged.update(attrs)
        entry: dict[str, Any] = {"attributes": attrs}
        if swaps or unused:
            entry["abilities"], entry["auras"] = v["AbilityIds"], v["AuraIds"]
        out[t] = entry
    return out


def base_record(card: dict) -> tuple[dict, dict]:
    text = CardText(card)
    lines = [text.render(t, i) for i, t in shown_tooltips(card)]
    if any(a.get("Lifesteal") for a in text.attrs.values()):
        lines.append("Lifesteal")  # the game draws this on the card's art instead
    rules = {"tiers": tier_rules(card), **compact_rules(card)}
    tier = min(TIERS.index(t) for t in card["Tiers"])
    return {"name": title(card), "cardId": card["Id"], "tier": tier, "lines": lines}, rules


def dedupe(seq: list) -> list:
    return list(dict.fromkeys(x for x in seq if x))


def item_record(card: dict) -> dict:
    base, rules = base_record(card)
    enchants, enchant_rules = {}, {}
    for name, e in (card.get("Enchantments") or {}).items():
        text = CardText(card, e)
        lines = [text.render(t) for t in tooltips(e) if t]
        if not lines:
            continue
        enchants[name] = ". ".join(l.rstrip(".") for l in lines)
        r = compact_rules(e)
        if e.get("Attributes"):
            r["attributes"] = e["Attributes"]
        tags = dedupe((e.get("Tags") or []) + (e.get("HiddenTags") or []))
        if tags:
            r["tags"] = tags
        enchant_rules[name] = r
    out: dict[str, Any] = {
        "name": base["name"], "cardId": base["cardId"], "tier": base["tier"],
        "tags": dedupe([*card["Heroes"], card["Size"], *card["Tags"], *card["HiddenTags"]]),
        "cooldown": per_tier(card, "CooldownMax", 1000),
        "ammo": per_tier(card, "AmmoMax"),
        "text": base["lines"], "enchants": enchants,
    }
    multicast = per_tier(card, "Multicast")
    if multicast not in (None, 1):
        out["multicast"] = multicast
    quests, quest_rules = {}, []
    for q in card.get("Quests") or []:
        for entry in q["Entries"]:
            reward = entry.get("Reward") or {}
            goal, gain = tooltips(entry), tooltips(reward)
            if not (goal and gain and goal[0] and gain[0]):
                continue
            label = goal[0] if re.search(r"\d", goal[0]) else f"{goal[0]} ({num(entry.get('Target') or 1)})"
            text = CardText(card, reward)
            quests[label] = text.render(gain[0])
            r = compact_rules(reward)
            if reward.get("Attributes"):
                r["attributes"] = reward["Attributes"]
            by_tier = {t: {"attributes": v["Attributes"]} for t, v in (reward.get("Tiers") or {}).items() if v.get("Attributes")}
            if by_tier:
                r["tiers"] = by_tier
            tags = dedupe((reward.get("Tags") or []) + (reward.get("HiddenTags") or []))
            if tags:
                r["tags"] = tags
            quest_rules.append(r)
    if quests:
        out["quests"] = quests
        rules["quests"] = quest_rules
    if enchant_rules:
        rules["enchants"] = enchant_rules
    out["rules"] = rules
    return out


def skill_record(card: dict) -> dict:
    base, rules = base_record(card)
    return {
        "name": base["name"], "cardId": base["cardId"], "tier": base["tier"],
        "tags": dedupe([*card["Heroes"], "Skill", *card["Tags"], *card["HiddenTags"]]),
        "text": base["lines"], "rules": rules,
    }


# ---------------------------------------------------------------------------
# bazaardb.gg
# ---------------------------------------------------------------------------


def template(text: str) -> str:
    """Tooltip text without live counters or spacing, for comparing the two sources."""
    return re.sub(r"\s+", " ", re.sub(r"\[[^\]]*\]", "", text)).strip()


def site_lines(entry: dict) -> list[str]:
    return [t["text"] for t in entry["Tooltips"] if t["type"] in ("Active", "Passive")]


def outdated(site: dict, card: dict) -> Optional[str]:
    """Why the game file's version of a card isn't the site's current one, or None if they agree."""
    theirs = [template(t) for t in site_lines(site) if t != "Lifesteal"]
    if sorted(theirs) != sorted(template(t) for _, t in shown_tooltips(card)):
        return "text changed"
    text = CardText(card)
    tiers = [t for t in text.tiers if t != "Legendary"] or text.tiers
    if set(site["Tiers"]) - {"Legendary"} != set(tiers) - {"Legendary"}:
        return "tiers changed"
    for token, values in (site.get("TooltipReplacements") or {}).items():
        on = [i for i, line in shown_tooltips(card) if token in line]
        for t in tiers:
            if not set(on) & set(card["Tiers"][t]["TooltipIds"]):
                continue
            want = values.get(t, values.get("Fixed"))
            try:
                got = text.token(token.strip("{}"), t)[0]
            except (Unresolved, KeyError):
                continue  # depends on the board; the site just shows 0
            if want and abs(got - want) > 0.011:
                return f"{token} at {t}: {num(got)} is now {num(want)}"
    return None


def site_text(entry: dict) -> list[str]:
    """The site's text with its numbers filled in."""
    tiers = [t for t in entry["Tiers"] if t != "Legendary"] or entry["Tiers"]

    def fill(text: str, values: dict) -> str:
        def sub(m: re.Match) -> str:
            v = values.get(m[0])
            if not v:
                return ""
            shown = [num(n) for n in [*(v.get(t) for t in tiers), v.get("Fixed")] if n is not None]
            if not shown:
                return ""
            return shown[0] if len(set(shown)) == 1 else "(" + " » ".join(shown) + ")"
        return re.sub(r" {2,}", " ", re.sub(r"\s*\[[^\]]*\]", "", TOKEN_RE.sub(sub, text)).replace("\n", ", ")).strip()

    return [fill(t, entry.get("TooltipReplacements") or {}) for t in site_lines(entry)]


def from_site(entry: dict, record: Optional[dict]) -> dict:
    """A record for a card whose rules we don't have yet, from the site's text."""
    kind = entry["Type"]
    out: dict[str, Any] = dict(record or {"name": entry["Title"], "cardId": None})
    out.pop("rules", None)
    out.pop("quests", None)
    out.update(tier=TIERS.index(entry["Tiers"][0]), text=site_text(entry))
    size = [entry["Size"]] if kind == "Item" else []
    out["tags"] = dedupe([*entry["Heroes"], *size, *(["Skill"] if kind == "Skill" else []), *(t for t in entry["Tags"] if t != "Item")])
    if kind == "Item":
        out.setdefault("cooldown", None)
        out.setdefault("ammo", None)
        enchants = {}
        for name, e in (entry.get("Enchantments") or {}).items():
            lines = site_text({"Tooltips": e["tooltips"], "Tiers": entry["Tiers"], "TooltipReplacements": e.get("tooltipReplacements")})
            enchants[name] = ". ".join(l.rstrip(".") for l in lines)
        out["enchants"] = enchants
        for t in entry["Tooltips"]:
            if m := re.fullmatch(r"Multicast: (\d+)", t["text"]):
                out["multicast"] = int(m[1])
    return out


def reconcile(records: list[dict], kind: str, cards: dict, site: dict, build: Any) -> tuple[list[dict], list[str]]:
    """Keep the rules of cards that match the site; use the site's text for the rest."""
    listed: dict[str, list[dict]] = defaultdict(list)
    for e in site.values():
        if e["Type"] == kind:
            listed[e["Title"]].append(e)
    same_name: dict[str, list[dict]] = defaultdict(list)
    for c in cards.values():
        if c["Type"] == kind:
            same_name[title(c)].append(c)

    def matching(entries: list[dict], name: str) -> Optional[dict]:
        """Several cards can share a name. Any that agrees with the site will do."""
        return next((c for c in same_name[name] for e in entries if outdated(e, c) is None), None)

    out, notes = [], []
    for r in records:
        entries = listed.pop(r["name"], None)
        if not entries:
            out.append(r)  # event-only cards the site doesn't list
            continue
        reasons = [outdated(e, cards[r["cardId"]]) for e in entries]
        if None in reasons:
            out.append(r)
        elif card := matching(entries, r["name"]):
            out.append(build(card))
        else:
            out.append(from_site(entries[0], r))
            notes.append(f"{r['name']}: {reasons[0]}")
    for name, entries in listed.items():
        if card := matching(entries, name):
            out.append(build(card))
            continue
        out.append(from_site(entries[0], None))
        notes.append(f"{name}: new card, not in the game file (no cooldown known)")
    return out, notes


def monster_record(card: dict, monster: dict, cards: dict, day: int, estimated: bool) -> dict:
    player = monster["Player"]

    def entry(it: dict) -> Optional[dict]:
        t = cards.get(it["TemplateId"])
        if not t:
            return None
        lowest = min(TIERS.index(x) for x in t["Tiers"])
        out: dict[str, Any] = {"name": title(t), "tier": max(TIERS.index(it["Tier"]), lowest)}
        if it.get("EnchantmentType"):
            out["enchant"] = it["EnchantmentType"]
        if it.get("Attributes"):
            out["attributes"] = it["Attributes"]
        return out

    hand = sorted(player["Hand"]["Items"], key=lambda i: int(i["SocketId"].split("_")[1]))
    out: dict[str, Any] = {
        "id": card["Id"], "name": title(card), "day": day, "health": player["Attributes"]["HealthMax"],
        "skills": [e for e in map(entry, player["Skills"]) if e],
        "items": [e for e in map(entry, hand) if e],
    }
    if estimated:
        out["dayEstimated"] = True
    if player["Attributes"].get("HealthRegen"):
        out["regen"] = player["Attributes"]["HealthRegen"]
    return out


# ---------------------------------------------------------------------------


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", re.sub(r"['’.]", "", name.lower())).strip("-") or "unnamed"


def write_folder(folder: Path, records: list[dict]) -> None:
    """Replace the folder's JSON files. Files that didn't change keep their bytes, so diffs show the patch."""
    folder.mkdir(parents=True, exist_ok=True)
    names: dict[str, str] = {}
    for r in sorted(records, key=lambda r: r["name"]):
        s = slug(r["name"])
        if s in names:
            s = f"{s}-{(r.get('cardId') or r['id'])[:8]}"
        names[s] = json.dumps(r, indent=2, ensure_ascii=False) + "\n"
    for old in folder.glob("*.json"):
        if old.stem not in names:
            old.unlink()
    for s, body in names.items():
        path = folder / f"{s}.json"
        if not path.exists() or path.read_text(encoding="utf-8") != body:
            path.write_text(body, encoding="utf-8", newline="\n")


def pick(cards: list[dict], needed: set[str]) -> list[dict]:
    """One card per title: the one players can find, else one that only events hand out."""
    rank = {"Always": 0, "GuidOnly": 1, "Never": 2}
    best: dict[str, dict] = {}
    for c in sorted(cards, key=lambda c: (rank[c["SpawningEligibility"]], c["InternalName"].startswith("["), c["Id"])):
        if c["SpawningEligibility"] == "Never" and c["Id"] not in needed:
            continue
        best.setdefault(title(c), c)
    return list(best.values())


def as_text(d: Any) -> str:
    return d.decode("utf-8") if isinstance(d, bytes) else d


def stamp_page() -> None:
    """Sets the "last updated" date in the site's header."""
    page = ROOT / "index.html"
    html = page.read_bytes().decode("utf-8")
    today = f"{date.today():%b} {date.today().day}"
    new, n = re.subn(r'title="Last Updated: [^"]*">[^<]*<', f'title="Last Updated: {today}, {date.today().year}">{today}<', html)
    if n == 1:
        page.write_bytes(new.encode("utf-8"))
    else:
        print("Couldn't find the last updated date in index.html")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--dump", type=Path, default=DEFAULT_DUMP)
    ap.add_argument("--out", type=Path, default=ROOT / "data")
    args = ap.parse_args()
    if not args.db.exists():
        sys.exit(f"No card database at {args.db}. Start The Bazaar once, or pass --db.")

    # Read a copy, so a running game can't be disturbed.
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "GameData.db")
        shutil.copyfile(args.db, copy)
        con = sqlite3.connect(copy)
        cards = {i: json.loads(as_text(d).replace('"Hero8"', f'"{DRAGONS}"')) for i, d in con.execute("select Id, Data from cards")}
        monsters = {i: json.loads(d) for i, d in con.execute("select Id, Data from monsters")}
        con.close()

    combats = [c for c in cards.values() if c["Type"] == "CombatEncounter" and "PVP" not in c["InternalName"].upper()
               and "PVP" not in title(c).upper() and c["CombatantType"].get("MonsterTemplateId") in monsters]
    combats = pick(combats, set())
    needed = set()
    for c in combats:
        p = monsters[c["CombatantType"]["MonsterTemplateId"]]["Player"]
        needed |= {i["TemplateId"] for i in p["Hand"]["Items"] + p["Skills"]}

    items = [item_record(c) for c in pick([c for c in cards.values() if c["Type"] == "Item"], needed)]
    skills = [skill_record(c) for c in pick([c for c in cards.values() if c["Type"] == "Skill"], needed)]

    site = json.loads(args.dump.read_text(encoding="utf-8").replace('"The Dragons"', f'"{DRAGONS}"')) if args.dump.exists() else None
    notes: list[str] = []
    if site:
        items, changed_items = reconcile(items, "Item", cards, site, item_record)
        skills, changed_skills = reconcile(skills, "Skill", cards, site, skill_record)
        notes = changed_items + changed_skills
    else:
        print(f"No {args.dump}: skipping the bazaardb.gg comparison. Run `npm run data:fetch` first.")

    # The database has no day for monsters. The site does; estimate the rest from monster level.
    known = {}
    for f in (args.out / "monsters").glob("*.json"):
        m = json.loads(f.read_text(encoding="utf-8"))
        if not m.get("dayEstimated"):
            known[m["name"]] = m["day"]
    for e in (site or {}).values():
        if e["Type"] == "CombatEncounter" and e["MonsterMetadata"].get("day"):
            known[e["Title"]] = e["MonsterMetadata"]["day"]
    by_level = defaultdict(list)
    for c in combats:
        if title(c) in known:
            by_level[c["CombatantType"]["Level"]].append(known[title(c)])

    def day_for(c: dict) -> tuple[int, bool]:
        if title(c) in known:
            return known[title(c)], False
        level = c["CombatantType"]["Level"]
        near = min(by_level, key=lambda l: (abs(l - level), l), default=None) if by_level else None
        return (round(statistics.median(by_level[near])) if near is not None else max(1, min(10, level))), True

    records = []
    for c in combats:
        day, estimated = day_for(c)
        m = monster_record(c, monsters[c["CombatantType"]["MonsterTemplateId"]], cards, day, estimated)
        if m["items"] or m["skills"]:
            records.append(m)

    write_folder(args.out / "items", items)
    write_folder(args.out / "skills", skills)
    write_folder(args.out / "monsters", records)

    unresolved = [f"{r['name']}: {t}" for r in items + skills
                  for t in [*r["text"], *r.get("enchants", {}).values(), *r.get("quests", {}).values()]
                  if "\0" in t or "{" in t]
    if args.out == ROOT / "data":
        stamp_page()
    print(f"{len(items)} items, {len(skills)} skills, {len(records)} monsters -> {args.out}")
    if notes:
        print(f"{len(notes)} cards changed since the game file was written. Start the game, then run this again to get their rules:")
        print("\n".join("  " + n for n in notes[:40]) + ("\n  ..." if len(notes) > 40 else ""))
    if unresolved:
        print(f"{len(unresolved)} lines still have unresolved values:")
        print("\n".join("  " + u.replace("\0", "?") for u in unresolved[:80]))


if __name__ == "__main__":
    main()
