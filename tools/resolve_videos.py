#!/usr/bin/env python3
"""Resolve listening videos for songs that have no official video in the DB.

765AS songs are resolved from YouTube, SideM songs from YouTube Music;
both go through the YouTube Music search API (filter="songs"), which
returns clean official audio tracks instead of random uploads. Matching is
strict: the candidate title must match the song title after normalisation,
and solo/TV-size/live/remix variants are penalised unless the song title
itself asks for them.

Results are cached in data/video_overrides.json and merged into
data/songs.json by tools/fetch_songs.py. Already-resolved songs are skipped,
so re-runs only search for new songs.
"""
import argparse
import json
import re
import unicodedata
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from ytmusicapi import YTMusic

ROOT = Path(__file__).resolve().parent.parent
SONGS_PATH = ROOT / "data" / "songs.json"
OVERRIDES_PATH = ROOT / "data" / "video_overrides.json"

BRAND_QUERY = {
    "as": "アイドルマスター",
    "sidem": "SideM",
    "cg": "シンデレラガールズ",
    "ml": "ミリオンライブ",
    "sc": "シャイニーカラーズ",
    "gakuen": "学園アイドルマスター",
    "876": "アイドルマスター",
    "joint": "アイドルマスター",
}
VARIANT_PENALTY = ["ソロ", "solo", "tv size", "live", "remix", "カバー", "cover", "カラオケ", "instrumental", "off vocal"]


def normalize(text):
    text = unicodedata.normalize("NFKC", text or "").lower()
    text = re.sub(r"\(m@ster version\)", "", text)
    text = re.sub(r"[\s\-・.,、。!！?？'’\"~〜/／()（）\[\]【】☆★♡♥:：;；]", "", text)
    return text


def candidate_base_title(title):
    # YTM titles often look like "曲名 - English Title" or "曲名 (Ver.) - ...".
    return re.split(r"\s+-\s+", title)[0].strip()


def score_candidate(song, cand):
    title = normalize(song["title"])
    cand_title = normalize(candidate_base_title(cand.get("title") or ""))
    if not cand_title:
        return -1
    if cand_title == title:
        score = 100.0
    elif cand_title.startswith(title):
        # Only allow version-style suffixes, not different songs that merely
        # share a prefix (e.g. "Happy!" vs "Happy Darling").
        remainder = cand_title[len(title):]
        if re.fullmatch(r"(ver|version|m@ster|master|\d{4}|game|full|short|size)*", remainder):
            score = 94.0
        else:
            return -1
    elif title.startswith(cand_title):
        remainder = title[len(cand_title):]
        if re.fullmatch(r"(ver|version|m@ster|master|\d{4}|game|full|short|size)*", remainder):
            score = 90.0
        else:
            return -1
    else:
        return -1

    lowered = (cand.get("title") or "").lower()
    song_lowered = song["title"].lower()
    for word in VARIANT_PENALTY:
        if word in lowered and word not in song_lowered:
            score -= 25

    artists = " ".join(a.get("name", "") for a in cand.get("artists") or [])
    # Artist gate: generic titles ("DREAM", "my song") match unrelated songs
    # easily, so require an Idolmaster-flavoured artist credit.
    artist_markers = ["cv:", "im@s", "idolm@ster", "idolmaster", "315", "765", "876"]
    unit_match = bool(song.get("unit")) and normalize(song["unit"]) in normalize(artists)
    member_match = any(m and m in artists for m in song.get("members") or [])
    if not (unit_match or member_match or any(m in artists.lower() for m in artist_markers)):
        return -1
    if song.get("unit") and normalize(song["unit"]) in normalize(artists):
        score += 10
    for member in song.get("members") or []:
        if member and member in artists:
            score += 6
            break
    if "315" in artists and song["category"] == "sidem":
        score += 5

    duration = cand.get("duration_seconds") or 0
    if duration and duration < 90:
        score -= 20
    if duration and 120 <= duration <= 480:
        score += 3
    return score


def resolve_one(song):
    yt = YTMusic()
    singer = song.get("unit") or (song["members"][0] if song.get("members") else "")
    brand = BRAND_QUERY.get(song["category"], "")
    queries = [
        " ".join(x for x in [song["title"], singer, brand] if x),
        f"{song['title']} M@STER VERSION" if song["category"] == "as" else f"{song['title']} {singer}",
        f"{song['title']} {brand}",
    ]
    best, best_score = None, 0.0
    for query in dict.fromkeys(queries):
        try:
            results = yt.search(query, filter="songs", limit=10)
        except Exception as exc:
            print(f"  ERROR {song['title']}: {exc}", flush=True)
            continue
        for cand in results:
            if not cand.get("videoId"):
                continue
            score = score_candidate(song, cand)
            if score > best_score:
                best, best_score = cand, score
        if best_score >= 100:
            break
    if best is None or best_score < 80:
        return song["id"], None
    return song["id"], {
        "video_id": best["videoId"],
        "source": "youtube" if song["category"] == "as" else "youtube-music",
        "matched_title": best.get("title"),
        "artist": ", ".join(a.get("name", "") for a in best.get("artists") or []),
        "score": round(best_score, 1),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--categories", default="as,sidem")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()
    categories = set(args.categories.split(","))

    data = json.loads(SONGS_PATH.read_text(encoding="utf-8"))
    overrides = {}
    if OVERRIDES_PATH.exists():
        overrides = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))

    cutoff = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
    def needs_resolve(song):
        entry = overrides.get(song["id"])
        if entry is None:
            return True
        if entry.get("video_id"):
            return False
        return (entry.get("attempted_at") or "") < cutoff
    targets = [
        s for s in data["songs"]
        if s["category"] in categories and not s.get("video_id") and needs_resolve(s)
    ]
    if args.limit:
        targets = targets[: args.limit]
    print(f"targets: {len(targets)} (already resolved: {len(overrides)})", flush=True)

    resolved = 0
    done = 0
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for song_id, result in pool.map(resolve_one, targets):
            done += 1
            if result:
                overrides[song_id] = result
                resolved += 1
            else:
                overrides[song_id] = {
                    "video_id": None,
                    "attempted_at": datetime.now(timezone.utc).isoformat(),
                }
            if done % 20 == 0:
                OVERRIDES_PATH.write_text(
                    json.dumps(overrides, ensure_ascii=False, indent=1, sort_keys=True),
                    encoding="utf-8",
                )
                print(f"  ... {done}/{len(targets)} resolved {resolved}", flush=True)
    OVERRIDES_PATH.write_text(
        json.dumps(overrides, ensure_ascii=False, indent=1, sort_keys=True), encoding="utf-8"
    )
    print(f"done: resolved {resolved}/{len(targets)}, total overrides {len(overrides)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
