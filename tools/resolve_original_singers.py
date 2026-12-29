#!/usr/bin/env python3
"""Resolve original (first-release) singers for each song.

The アイマス楽曲DB member list accumulates every idol who has ever sung a
version of a song, so it does not show the original members. This script
uses アイドルマスター楽曲メモ (music765plus.com), whose per-song pages record
the original unit / singers in a {{Song}} template, and caches the result
in data/original_singers.json. fetch_songs.py merges the cache into
data/songs.json.

Polite by design: one list page plus batched MediaWiki API requests
(50 titles per request), and only songs missing from the cache (or whose
last attempt is over 30 days old) are fetched again.
"""
import argparse
import html
import json
import re
import time
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SONGS_PATH = ROOT / "data" / "songs.json"
OUT_PATH = ROOT / "data" / "original_singers.json"
LIST_URL = (
    "https://www.music765plus.com/"
    "%E3%82%A2%E3%82%A4%E3%83%89%E3%83%AB%E3%83%9E%E3%82%B9%E3%82%BF%E3%83%BC_"
    "%E3%82%AA%E3%83%AA%E3%82%B8%E3%83%8A%E3%83%AB%E6%9B%B2%E4%B8%80%E8%A6%A7"
)
API_URL = "https://www.music765plus.com/api.php"
UA = {"User-Agent": "imas-ranking-maker/0.1 (+https://github.com/cocoahot/imas-ranking-maker)"}

WIKI_BRAND_TO_CATEGORY = {
    "[765]": "as",
    "[961]": "as",
    "[CIN]": "cg",
    "[MIL]": "ml",
    "[SdM]": "sidem",
    "[SYC]": "sc",
    "[GKM]": "gakuen",
    "[876]": "876",
    "[VLV]": "876",
    "[合同]": "joint",
}
OVERALL_LABEL = {
    "as": "765PRO ALLSTARS",
    "cg": "THE IDOLM@STER CINDERELLA GIRLS",
    "ml": "MILLIONSTARS",
    "sidem": "315プロダクション",
    "sc": "シャイニーカラーズ",
    "gakuen": "初星学園",
    "876": "876PRO ALLSTARS",
    "joint": "合同曲",
}


def fetch(url):
    last_error = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=60) as res:
                return res.read().decode("utf-8", "replace")
        except Exception as error:  # transient 403/5xx from the wiki host
            last_error = error
            print(f"  fetch failed (attempt {attempt}/3): {error}", flush=True)
            if attempt < 3:
                time.sleep(20)
    raise last_error


def normalize_title(title):
    text = unicodedata.normalize("NFKC", title).lower()
    return re.sub(r"[\s\-_・･~〜!！?？.。、,，:：;；'\"“”‘’()（）\[\]【】/／&＆+＋*＊#＃@＠]", "", text)


def strip_tags(fragment):
    return html.unescape(re.sub(r"<[^>]+>", "", fragment)).strip()


def parse_list_page(page):
    rows = []
    for m in re.finditer(r'<tr class="filter-row[^"]*">(.*?)</tr>', page, re.S):
        cells = re.findall(r"<td[^>]*>(.*?)</td>", m.group(1), re.S)
        if len(cells) < 5:
            continue
        link = re.search(r'href="/([^"]+)"', cells[1])
        page_title = urllib.parse.unquote(link.group(1)).replace("_", " ") if link else ""
        rows.append(
            {
                "brand": strip_tags(cells[0]),
                "title": strip_tags(cells[1]),
                "singer_text": strip_tags(cells[2]),
                "page_title": page_title,
            }
        )
    return rows


def clean_wiki_text(text):
    text = re.sub(r"\[\[([^|\]]+)\|([^\]]+)\]\]", r"\2", text)
    text = re.sub(r"\[\[([^\]]+)\]\]", r"\1", text)
    text = re.sub(r"\{\{[^}]*\}\}", "", text)
    return text.strip()


def clean_members(text):
    text = clean_wiki_text(text)
    m = re.match(r"^[^\[\]]+\[(.+)\]$", text, re.S)
    if m and ("、" in m.group(1) or "," in m.group(1)):
        text = m.group(1)
    members = []
    for part in re.split(r"[、,，＆&]", text):
        name = part.strip()
        name = re.sub(r"[(（][^()（）]*[)）]\s*$", "", name).strip()
        name = name.strip("[]【】")
        if name and name not in members and name not in ("オリジナル・カラオケ", "BGM", "カラオケ"):
            members.append(name)
    return members


def clean_unit(text):
    unit = clean_wiki_text(text)
    if unit in ("", "-", "－") or unit.startswith("(") or unit.startswith("（"):
        return ""
    return unit


def parse_song_template(content):
    fields = {}
    m = re.search(r"\{\{Song\s*\n(.*?)\n\}\}", content, re.S)
    if not m:
        return fields
    for line in m.group(1).splitlines():
        if line.startswith("|") and "=" in line:
            key, value = line[1:].split("=", 1)
            fields[key.strip()] = value.strip()
    return fields


def first_cd_members(content):
    start = content.find("収録メディア")
    if start < 0:
        return []
    section = content[start:]
    for block in re.finditer(r"\{\{Infobox_CD2(.*?)\n\}\}", section, re.S):
        for name_field in re.finditer(r"\|名前\d*\s*=\s*(.+)", block.group(1)):
            members = clean_members(name_field.group(1))
            if members:
                return members
    return []


def expand_short_names(names, db_members):
    expanded = []
    for name in names:
        if name in db_members or len(name) >= 4:
            expanded.append(name)
            continue
        matches = [m for m in db_members if m.endswith(name)]
        expanded.append(matches[0] if len(matches) == 1 else name)
    return expanded


def singer_from_list_text(text, category, db_members):
    text = text.strip()
    if not text:
        return {}
    note = ""
    m = re.match(r"^[(（]([^)）]*)[)）]\s*(.*)$", text, re.S)
    if m:
        note, text = m.group(1), m.group(2).strip()
    if "全体曲" in note or "全員曲" in note or "全体曲" in text or "全員曲" in text:
        label = text if text and "曲" not in text else OVERALL_LABEL.get(category, "")
        return {"unit": label, "members": []} if label else {}
    if not text:
        return {}
    if "UNIT" in note:
        return {"unit": text, "members": []}
    members = expand_short_names(clean_members(text), db_members)
    return {"unit": "", "members": members} if members else {}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workers", type=int, default=1, help="unused; API batches are sequential")
    parser.add_argument("--force", action="store_true", help="refetch every song")
    args = parser.parse_args()

    songs = json.loads(SONGS_PATH.read_text(encoding="utf-8"))["songs"]
    cache = {}
    if OUT_PATH.exists():
        cache = json.loads(OUT_PATH.read_text(encoding="utf-8"))
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=30)

    def needs_fetch(song):
        if args.force:
            return True
        entry = cache.get(song["id"])
        if not entry:
            return True
        if entry.get("members") or entry.get("unit"):
            return False
        attempted = entry.get("attempted_at")
        if not attempted:
            return True
        return datetime.fromisoformat(attempted) < cutoff

    targets = [s for s in songs if needs_fetch(s)]
    print(f"songs: {len(songs)}, to resolve: {len(targets)}", flush=True)
    if not targets:
        return 0

    print("fetching original song list ...", flush=True)
    try:
        rows = parse_list_page(fetch(LIST_URL))
    except Exception as error:
        # Singer resolution is best-effort: keep the existing cache and let
        # the daily data update proceed instead of failing the whole run.
        print(f"  list fetch failed, keeping existing cache: {error}")
        return 0
    print(f"  list rows: {len(rows)}")

    by_key = {}
    by_title = {}
    for row in rows:
        category = WIKI_BRAND_TO_CATEGORY.get(row["brand"])
        key_title = normalize_title(row["title"])
        by_title.setdefault(key_title, []).append(row)
        if category:
            by_key.setdefault((category, key_title), row)

    matched = {}
    for song in targets:
        key_title = normalize_title(song["title"])
        row = by_key.get((song["category"], key_title))
        if row is None:
            candidates = by_title.get(key_title, [])
            if len(candidates) == 1:
                row = candidates[0]
        if row is not None and row["page_title"]:
            matched[song["id"]] = row
    print(f"  matched to wiki pages: {len(matched)}")

    page_contents = {}
    page_titles = sorted({row["page_title"] for row in matched.values()})

    def fetch_batch(batch):
        params = {
            "action": "query",
            "prop": "revisions",
            "rvprop": "content",
            "rvslots": "main",
            "titles": "|".join(batch),
            "format": "json",
            "formatversion": "2",
        }
        url = API_URL + "?" + urllib.parse.urlencode(params)
        try:
            data = json.loads(fetch(url))
        except Exception:
            if len(batch) == 1:
                print(f"  wiki page failed: {batch[0]}", flush=True)
                return
            mid = len(batch) // 2
            fetch_batch(batch[:mid])
            fetch_batch(batch[mid:])
            return
        for page in data.get("query", {}).get("pages", []):
            revisions = page.get("revisions") or []
            if revisions:
                content = revisions[0].get("slots", {}).get("main", {}).get("content", "")
                page_contents[page["title"]] = content

    for i in range(0, len(page_titles), 50):
        fetch_batch(page_titles[i : i + 50])
        print(f"  wiki pages fetched: {min(i + 50, len(page_titles))}/{len(page_titles)}", flush=True)
        time.sleep(0.5)

    resolved = 0
    for song in targets:
        row = matched.get(song["id"])
        result = {}
        if row is not None:
            content = page_contents.get(row["page_title"], "")
            fields = parse_song_template(content)
            members = clean_members(fields.get("歌手", ""))
            unit = clean_unit(fields.get("ユニット", ""))
            if members:
                result = {"unit": unit, "members": members, "source": "music765plus Song template"}
            elif unit:
                result = {"unit": unit, "members": [], "source": "music765plus Song template"}
            else:
                result = singer_from_list_text(row["singer_text"], song["category"], song.get("members", []))
                if result:
                    result["source"] = "music765plus list"
                else:
                    cd_members = first_cd_members(content)
                    if cd_members:
                        result = {"unit": "", "members": cd_members, "source": "music765plus first CD"}
        if result.get("members") or result.get("unit"):
            resolved += 1
        cache[song["id"]] = {**result, "attempted_at": now.isoformat()}

    OUT_PATH.write_text(json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8")
    total = sum(
        1
        for s in songs
        if cache.get(s["id"], {}).get("members") or cache.get(s["id"], {}).get("unit")
    )
    print(f"resolved this run: {resolved}; coverage: {total}/{len(songs)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
