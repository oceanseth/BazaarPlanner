"""Adds missing card and monster pictures from the game's own files.

    pip install UnityPy addressablestools "pillow>=11.3"
    npm run data:art

Reads the art the game has already downloaded to this PC. If something isn't there yet,
look at it once in the game and run this again. Existing pictures are left alone; delete
one to have it made again.
"""
from __future__ import annotations

import glob, json, os, re, sqlite3, sys, warnings
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import UnityPy
from AddressablesTools import parse
from PIL import Image

warnings.simplefilter("ignore")
ROOT = Path(__file__).resolve().parent.parent
IMAGES = ROOT / "public/images"
LOW = Path(os.environ["USERPROFILE"]) / "AppData/LocalLow"
GAME = Path(os.environ["APPDATA"]) / "Tempo Launcher - Beta/game/buildx64/TheBazaar_Data"
DB = LOW / "Tempo Storm/The Bazaar/prod/cache/GameData.db"
CACHE = LOW / "Unity/Tempo Storm_The Bazaar"
SIZE = 256


def clean_name(name: str) -> str:
    """Same as Item.cleanName() in js/Item.js."""
    source = (ROOT / "js/Item.js").read_text("utf8")
    pattern = re.search(r"static cleanName\(.*?replace\(/\[(.+?)\]/g", source, re.S)
    assert pattern, "Item.cleanName() changed; update clean_name() here"
    return re.sub(f"[{pattern[1]}]", "", name)


def unity_version() -> str:
    head = (GAME / "globalgamemanagers").read_bytes()[:4096]
    return re.search(rb"\d{4}\.\d+\.\d+[abf]\d+", head)[0].decode()


def missing() -> list[tuple[str, Path, str]]:
    """(name, picture to make, card id) for everything in data/ without a picture."""
    out = []
    for kind in ("items", "skills", "monsters"):
        for f in sorted((ROOT / "data" / kind).glob("*.json")):
            r = json.loads(f.read_text("utf8"))
            to = IMAGES / "monsters" / f"{r['id']}.avif" if kind == "monsters" else IMAGES / "items" / f"{clean_name(r['name'])}.avif"
            if not to.exists():
                out.append((r["name"], to, r.get("id") or r["cardId"]))
    return out


def art_keys() -> dict[str, str]:
    keys = {}
    for i, data in sqlite3.connect(f"file:{DB}?mode=ro", uri=True).execute("select Id, Data from cards"):
        card = json.loads(data)
        keys[i] = card.get("ArtKey")
        monster = (card.get("CombatantType") or {}).get("MonsterTemplateId")
        if monster:
            keys.setdefault(monster, card.get("ArtKey"))
    return keys


def portrait(back: Image.Image | None, front: Image.Image | None) -> Image.Image:
    """A monster: its cut-out portrait standing on its background."""
    if not back or not front:
        return (back or front).convert("RGB")
    out = back.convert("RGBA").resize((512, 512), Image.LANCZOS)
    front = front.convert("RGBA")
    front.thumbnail((490, 490), Image.LANCZOS)
    drop = 512 - front.height - 8 if front.height < 470 else (512 - front.height) // 2
    out.alpha_composite(front, ((512 - front.width) // 2, drop))
    return out.convert("RGB")


def extract(job) -> list[str]:
    path, rows, materials, version = job
    UnityPy.config.FALLBACK_UNITY_VERSION = version
    env = UnityPy.load(Path(path).read_bytes())
    objects = {o.path_id: o for o in env.objects}
    assets = {}
    for name, info in next(o for o in env.objects if o.type.name == "AssetBundle").parse_as_object().m_Container:
        assets.setdefault(name, objects.get(info.asset.path_id))
    picture = lambda i: objects[i].parse_as_object().image if i in objects else None
    failed = []
    for name, to, asset in rows:
        try:
            o = assets[asset]
            if o.type.name in ("Texture2D", "Sprite"):
                image = o.parse_as_object().image.convert("RGBA")
            else:
                d = o.parse_as_dict()
                if "cardMaterialReference" in d:
                    material = assets[materials[d["cardMaterialReference"]["m_AssetGUID"]]].parse_as_dict()
                    image = picture(dict(material["m_SavedProperties"]["m_TexEnvs"])["_MainTex"]["m_Texture"]["m_PathID"]).convert("RGB")
                else:
                    image = portrait(*(picture(d[k]["m_PathID"]) for k in ("backgroundTextureReference", "portraitTextureReference")))
            image.resize((SIZE, SIZE), Image.LANCZOS).save(to, quality=63)
        except Exception as e:
            failed.append(f"{name}: {e!r}"[:200])
    return failed


def main() -> None:
    rows = missing()
    if not rows:
        return print("No pictures missing")
    resources = parse((GAME / "StreamingAssets/aa/catalog.bin").read_bytes()).Resources
    materials = {k: l[0].InternalId for k, l in resources.items() if l and str(l[0].InternalId).endswith(".mat")}
    cached = {Path(p).parent.name: p for p in glob.glob(f"{glob.escape(str(CACHE))}/*/*/__data")}
    keys, jobs, failed = art_keys(), defaultdict(list), []
    for name, to, card in rows:
        found = resources.get(keys.get(card))
        bundle = found and cached.get(found[0].Dependencies[0].Data.Object.Hash)
        if bundle:
            jobs[bundle].append((name, str(to), found[0].InternalId))
        else:
            failed.append(f"{name}: " + ("the game hasn't downloaded it yet" if found else "not in the game's catalogue"))
    with ProcessPoolExecutor(4) as pool:
        for f in pool.map(extract, [(p, r, materials, unity_version()) for p, r in jobs.items()]):
            failed += f
    print(f"{len(rows) - len(failed)} pictures added")
    if failed:
        print(f"{len(failed)} failed:", *failed, sep="\n  ")
        sys.exit(1)


if __name__ == "__main__":
    main()
