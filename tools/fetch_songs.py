#!/usr/bin/env python3
"""Import song data from アイマス楽曲DB (https://fujiwarahaji.me/).

Polite by design:
- The song list comes from a single page (/datalist).
- Per-song pages (singers / official video) are cached on disk, so a daily
  run only fetches pages for songs that are new or not yet cached.
- Concurrency is capped and requests are spaced out.
- If the imported count drops sharply versus the previous data file, the
  run aborts and keeps the old file (guards against source layout changes).

Output: data/songs.json
"""
import argparse
import html
import json
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

BASE = "https://fujiwarahaji.me"
UA = {"User-Agent": "imas-ranking-maker/0.1 (+https://github.com/; fan tool data import)"}
ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / "data" / "cache"
OUT_PATH = ROOT / "data" / "songs.json"

BRANDS = {
    "as": "765AS",
    "cg": "シンデレラガールズ",
    "ml": "ミリオンライブ！",
    "sidem": "SideM",
    "sc": "シャイニーカラーズ",
    "gakuen": "学園アイドルマスター",
    "876": "876プロ",
    "joint": "合同",
}
EXCLUDED_CATEGORIES = {"cover", "remix"}
PLACEHOLDER_RE = re.compile(r"(新曲|総選挙曲|仮タイトル|タイトル未定)")


def fetch(url: str) -> str:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read().decode("utf-8", "replace")


def strip_tags(fragment: str) -> str:
    text = re.sub(r"<br\s*/?>", "、", fragment)
    text = re.sub(r"<[^>]+>", "", text)
    return html.unescape(text).strip().strip("、").strip()


def parse_datalist(page: str) -> list[dict]:
    songs = []
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
        cells = re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)
        if len(cells) < 8:
            continue
        m = re.search(r'href="(?:https://fujiwarahaji\.me)?/music/([^/"]+)/(\d+)/?"[^>]*>(.*?)</a>', cells[0], re.S)
        if not m:
            continue
        category, post_id, title = m.group(1), int(m.group(2)), strip_tags(m.group(3))

        def num(cell: str) -> int:
            digits = re.sub(r"\D", "", strip_tags(cell))
            return int(digits) if digits else 0

        songs.append(
            {
                "id": f"{category}-{post_id}",
                "category": category,
                "post_id": post_id,
                "title": title,
                "lyricist": strip_tags(cells[1]),
                "composer": strip_tags(cells[2]),
                "arranger": strip_tags(cells[3]),
                "idol_count": num(cells[5]),
                "cd_count": num(cells[6]),
                "live_count": num(cells[7]),
                "url": f"{BASE}/music/{category}/{post_id}",
            }
        )
    return songs


def parse_song_page(page: str) -> dict:
    unit = ""
    m = re.search(r"<t[dh][^>]*>\s*ユニット\s*</t[dh]>\s*<td[^>]*>(.*?)</td>", page, re.S)
    if m:
        unit = strip_tags(m.group(1))

    members: list[str] = []
    section = page
    start = page.find("メンバー情報")
    if start >= 0:
        end = page.find("公式動画", start)
        section = page[start : end if end > start else None]
    for link_text in re.findall(
        r'href="(?:https://fujiwarahaji\.me)?/idol/[^"]*"[^>]*>(.*?)</a>', section, re.S
    ):
        name = strip_tags(link_text).split("\n")[0].strip()
        # Link text is "アイドル名\n声優名"; keep the idol name only.
        name = re.split(r"\s{2,}", name)[0].strip()
        if name and name not in members:
            members.append(name)

    video = re.search(r"youtube(?:-nocookie)?\.com/embed/([\w-]+)", page)
    return {
        "unit": unit,
        "members": members,
        "video_id": video.group(1) if video else None,
    }


def enrich(song: dict, delay: float) -> dict:
    cache_path = CACHE_DIR / f"{song['id']}.json"
    if cache_path.exists():
        extra = json.loads(cache_path.read_text(encoding="utf-8"))
    else:
        time.sleep(delay)
        extra = parse_song_page(fetch(song["url"]))
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps(extra, ensure_ascii=False), encoding="utf-8")
    return {**song, **extra}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=0, help="only process the first N included songs (testing)")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--delay", type=float, default=0.2, help="seconds to wait before each uncached page fetch")
    parser.add_argument("--skip-pages", action="store_true", help="do not fetch per-song pages")
    args = parser.parse_args()

    print("fetching datalist ...", flush=True)
    all_songs = parse_datalist(fetch(f"{BASE}/datalist"))
    print(f"  total rows: {len(all_songs)}")

    included = [s for s in all_songs if s["category"] in BRANDS]
    excluded = [s for s in all_songs if s["category"] in EXCLUDED_CATEGORIES]
    unknown = [s for s in all_songs if s["category"] not in BRANDS and s["category"] not in EXCLUDED_CATEGORIES]
    print(f"  included (original): {len(included)}")
    print(f"  excluded (cover/remix): {len(excluded)}")
    if unknown:
        cats = sorted({s['category'] for s in unknown})
        print(f"  WARNING unknown categories kept out: {cats} ({len(unknown)} songs)")

    if args.limit:
        included = included[: args.limit]

    if args.skip_pages:
        enriched = [{**s, "unit": "", "members": [], "video_id": None} for s in included]
    else:
        cached = sum(1 for s in included if (CACHE_DIR / f"{s['id']}.json").exists())
        print(f"  song pages: {cached} cached, {len(included) - cached} to fetch", flush=True)
        done = 0
        enriched = []
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            for song in pool.map(lambda s: enrich(s, args.delay), included):
                enriched.append(song)
                done += 1
                if done % 100 == 0:
                    print(f"  ... {done}/{len(included)}", flush=True)

    # Merge listening videos resolved by tools/resolve_videos.py
    # (765AS from YouTube, SideM from YouTube Music) for songs whose DB page
    # has no official video.
    overrides_path = ROOT / "data" / "video_overrides.json"
    if overrides_path.exists():
        overrides = json.loads(overrides_path.read_text(encoding="utf-8"))
        merged = 0
        for song in enriched:
            if not song.get("video_id") and overrides.get(song["id"], {}).get("video_id"):
                song["video_id"] = overrides[song["id"]]["video_id"]
                song["video_source"] = overrides[song["id"]].get("source")
                merged += 1
        print(f"  merged resolved videos: {merged}")

    # Override unit/members with the original (first-release) singers
    # resolved by tools/resolve_original_singers.py. The DB member list
    # accumulates every version's singers, so it is only a fallback.
    singers_path = ROOT / "data" / "original_singers.json"
    if singers_path.exists():
        singers = json.loads(singers_path.read_text(encoding="utf-8"))
        merged = 0
        for song in enriched:
            entry = singers.get(song["id"], {})
            if entry.get("members") or entry.get("unit"):
                song["unit"] = entry.get("unit", "")
                song["members"] = entry.get("members", [])
                merged += 1
        print(f"  merged original singers: {merged}")

    # Drop voice-actor-credited radio songs (not idol-credited).
    va_names = {
        "たかはし智秋", "今井麻美", "沼倉愛美", "原由実", "浅倉杏美",
        "原紗友里", "青木瑠璃子", "中村繪里子", "仁後真耶子", "長谷川明子",
    }
    before = len(enriched)
    enriched = [
        s for s in enriched
        if not (s.get("members") and all(m in va_names for m in s["members"]))
    ]
    print(f"  dropped voice-actor radio songs: {before - len(enriched)}")

    # Drop unreleased / placeholder songs: placeholder titles, or songs with
    # no CD, no live performance and no official video to listen to.
    final, dropped = [], []
    for song in enriched:
        if PLACEHOLDER_RE.search(song["title"]) or (
            song["cd_count"] == 0 and song["live_count"] == 0 and not song.get("video_id")
        ):
            dropped.append(song)
        else:
            final.append(song)
    print(f"  dropped as unreleased/placeholder: {len(dropped)}")
    for song in dropped[:20]:
        print(f"    - [{song['category']}] {song['title']}")

    final.sort(key=lambda s: (s["category"], s["post_id"]))
    for song in final:
        song["brand"] = BRANDS[song["category"]]

    if OUT_PATH.exists() and not args.limit:
        old = json.loads(OUT_PATH.read_text(encoding="utf-8"))
        old_count = len(old.get("songs", []))
        if old_count and len(final) < old_count * 0.95:
            print(
                f"ABORT: song count dropped {old_count} -> {len(final)} (>5%). Keeping old data.",
                file=sys.stderr,
            )
            return 1

    if OUT_PATH.exists() and not args.limit:
        old = json.loads(OUT_PATH.read_text(encoding="utf-8"))
        if old.get("songs") == final:
            print("no changes; keeping existing data file")
            return 0

    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": "アイマス楽曲DB (https://fujiwarahaji.me/)",
        "brands": BRANDS,
        "songs": final,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    with_video = sum(1 for s in final if s.get("video_id"))
    with_members = sum(1 for s in final if s.get("members") or s.get("unit"))
    print(f"wrote {OUT_PATH}: {len(final)} songs, {with_video} with video, {with_members} with singers")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
