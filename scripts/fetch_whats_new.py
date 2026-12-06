# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==2.0.1"]
# ///
"""AWS What's New の発表の一覧を取って Parquet にする。

使い方:
    uv run scripts/fetch_whats_new.py [--since 2026-11-01] [--until 2026-12-19]

What's New の RSS（/about-aws/whats-new/recent/feed/）は直近の 100 件しか返さないので、
What's New のページ自体が読み込んでいる公開の JSON（認証なし）を新しい順にページ送りして、
期間に入る発表を集める。題・日時・URL・タグだけを ZSTD で圧縮して public/data/reinvent.parquet に書く。
本文は持たない（集計には要らず、AWS の文章をまるごと再配布しないため）。
"""

from __future__ import annotations

import argparse
import json
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "data" / "reinvent.parquet"
API = "https://aws.amazon.com/api/dirs/items/search"
PAGE_SIZE = 100
USER_AGENT = "ai-builders-day-2026-duckdb-try (+https://github.com/umitsu-tech/ai-builders-day-2026-duckdb-try)"


def fetch_page(page: int) -> list[dict]:
    query = urllib.parse.urlencode(
        {
            "item.directoryId": "whats-new-v2",
            "sort_by": "item.additionalFields.postDateTime",
            "sort_order": "desc",
            "size": PAGE_SIZE,
            "item.locale": "en_US",
            "page": page,
        }
    )
    req = urllib.request.Request(f"{API}?{query}", headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)["items"]


def tag_names(tags: list[dict], namespace: str) -> list[str]:
    # 例: {"tagNamespaceId": "whats-new-v2#general-products", "name": "amazon-bedrock"}
    return sorted({t["name"] for t in tags if t.get("tagNamespaceId") == f"whats-new-v2#{namespace}"})


def collect(since: date, until: date) -> list[tuple]:
    rows: list[tuple] = []
    page = 0
    while True:
        items = fetch_page(page)
        if not items:
            break
        oldest = None
        for entry in items:
            fields = entry["item"]["additionalFields"]
            published = datetime.strptime(fields["postDateTime"], "%Y-%m-%dT%H:%M:%SZ")
            oldest = published
            if not (since <= published.date() <= until):
                continue
            rows.append(
                (
                    published,
                    fields["headline"].strip(),
                    "https://aws.amazon.com" + fields["headlineUrl"],
                    tag_names(entry.get("tags", []), "general-products"),
                    tag_names(entry.get("tags", []), "marketing-marchitecture"),
                )
            )
        if oldest is not None and oldest.date() < since:
            break
        page += 1
        time.sleep(1)  # 公開の API なので、ゆっくり取る
    return rows


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--since", type=date.fromisoformat, default=date(2026, 11, 1))
    parser.add_argument("--until", type=date.fromisoformat, default=datetime.now(timezone.utc).date())
    args = parser.parse_args()

    rows = collect(args.since, args.until)
    con = duckdb.connect()
    con.execute(
        """
        CREATE TABLE announcements (
            published_at TIMESTAMP,  -- UTC
            title VARCHAR,
            url VARCHAR,
            products VARCHAR[],
            categories VARCHAR[]
        )
        """
    )
    con.executemany("INSERT INTO announcements VALUES (?, ?, ?, ?, ?)", rows)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    # 同じ発表が 2 回入らないよう url で重ねを落とし、新しい順に並べて書く
    # PARQUET_VERSION V1 は、ブラウザの DuckDB Wasm（中身は DuckDB 1.4 系）でも確実に読めるように
    con.execute(
        f"""
        COPY (
            SELECT * FROM (
                SELECT DISTINCT ON (url) *
                FROM announcements
                ORDER BY url, published_at DESC
            )
            ORDER BY published_at DESC
        ) TO '{OUT}' (FORMAT parquet, COMPRESSION zstd, PARQUET_VERSION V1)
        """
    )
    count = con.execute(f"SELECT count(*) FROM '{OUT}'").fetchone()[0]
    print(f"{OUT.relative_to(ROOT)}: {count} 件, {OUT.stat().st_size:,} B ({args.since} 〜 {args.until})")


if __name__ == "__main__":
    main()
