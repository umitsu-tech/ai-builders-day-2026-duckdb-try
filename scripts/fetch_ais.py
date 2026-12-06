# /// script
# requires-python = ">=3.12"
# dependencies = ["duckdb==2.0.1"]
# ///
"""NOAA の AIS（米国の沿岸の船の位置）の 1 日分を取り、ページで配る Parquet を作る。

    uv run scripts/fetch_ais.py [--date 2025-06-30]

- 元のデータ: Office for Coastal Management, Nationwide Automatic Identification System 2025
  https://www.fisheries.noaa.gov/inport/item/77594 （MarineCadastre.gov。ログインなしで取れる）
- 出力: public/data/ais.parquet。NOAA の公式データではなく、次のように加工したもの
  - 船の持ち主につながる識別子（MMSI・IMO・コールサイン）は持たない
    - 国旗（flag）は、MMSI の先頭 3 桁（MID）を ITU の割り当て表に当てて先に作る
    - 船ごとの集計のための vessel_id は、保存しない乱数を混ぜて振るので、MMSI に戻せない
  - 緯度経度は 0.01°（約 1km）に丸める。時刻（ts）は分単位に切り捨てる
  - 列は ts, hour, flag, vessel_id, vessel_name, vessel_kind, length, sog, lat, lon だけにする
- 並び順は flag → vessel_id → ts、行グループは 200 万行
  - 船の名前や国旗の列が長く同じ値で続くので、よく縮む。国旗で絞るクエリは一部の行グループだけを読む
  - DuckDB Wasm は続けて読むと先読みを 16KB から倍々に伸ばすので、行グループを細かくしても
    読む量はあまり減らず、リクエストの数だけが増える（README の「データ」を参照）
- ブラウザの DuckDB（1.4 系）で読めるように PARQUET_VERSION V1 で書く
"""

import argparse
import html
import re
import time
import urllib.request
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "ais"
OUT = ROOT / "public" / "data" / "ais.parquet"
AIS_URL = "https://noaaocm.blob.core.windows.net/ais/csv2/csv{year}/ais-{date}.csv.zst"
MID_URL = "https://www.itu.int/gladapp/Allocation/MIDs"
USER_AGENT = "ai-builders-day-2026-duckdb-try (+https://github.com/umitsu-tech/ai-builders-day-2026-duckdb-try)"

# 船種のコード（ITU-R M.1371）を、読みやすい名前にまとめる
VESSEL_KIND = """
    CASE
      WHEN vessel_type = 30 THEN 'fishing'
      WHEN vessel_type IN (31, 32, 52) THEN 'tug'
      WHEN vessel_type = 35 THEN 'military'
      WHEN vessel_type = 36 THEN 'sailing'
      WHEN vessel_type = 37 THEN 'pleasure'
      WHEN vessel_type BETWEEN 40 AND 49 THEN 'high speed'
      WHEN vessel_type = 51 THEN 'search and rescue'
      WHEN vessel_type = 55 THEN 'law enforcement'
      WHEN vessel_type BETWEEN 60 AND 69 THEN 'passenger'
      WHEN vessel_type BETWEEN 70 AND 79 THEN 'cargo'
      WHEN vessel_type BETWEEN 80 AND 89 THEN 'tanker'
      WHEN vessel_type IS NULL OR vessel_type = 0 THEN NULL
      ELSE 'other'
    END
"""


def download(url: str, dest: Path) -> None:
    """取ってあれば使い回す。途中で止まったときに壊れたファイルが残らないよう、.part に書いてから名前を変える。"""
    if dest.exists() and dest.stat().st_size > 0:
        print(f"取得済み: {dest.relative_to(ROOT)}")
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    started = time.monotonic()
    with urllib.request.urlopen(request, timeout=120) as res, part.open("wb") as f:
        total = int(res.headers.get("content-length") or 0)
        done = 0
        while chunk := res.read(1 << 20):
            f.write(chunk)
            done += len(chunk)
            if total and done % (50 << 20) < (1 << 20):
                print(f"  {done / total:.0%}（{done:,} / {total:,} B、{time.monotonic() - started:.0f} 秒）")
    part.rename(dest)
    print(f"取得: {url}（{dest.stat().st_size:,} B、{time.monotonic() - started:.0f} 秒）")


def mid_countries() -> list[tuple[int, str]]:
    """ITU の MID の割り当て表から (MID, 国名) を作る。表そのものは配らず、国名だけを Parquet に入れる。"""
    page = CACHE / "itu-mids.html"
    download(MID_URL, page)
    text = page.read_text(encoding="utf-8", errors="replace")
    pairs: dict[int, set[str]] = {}
    for mids, name in re.findall(r"<tr>\s*<td[^>]*>(.*?)</td>\s*<td>(.*?)</td>\s*</tr>", text, re.S):
        # 「Liberia (Republic of)」のような正式名の括弧は外す（括弧ごとに外し、「China - Hong Kong」を残す）
        country = re.sub(r"\s*\([^)]*\)", "", html.unescape(name).strip())
        for mid in re.findall(r">\s*(\d{3})\s*<", mids):
            pairs.setdefault(int(mid), set()).add(country)
    # 1 つの MID を複数の地域が分けているとき（306 など）は「Netherlands - Curaçao」の共通の部分を使う
    countries = [(mid, sorted(names)[0].split(" - ")[0] if len(names) > 1 else next(iter(names))) for mid, names in sorted(pairs.items())]
    return [(mid, shorten(name)) for mid, name in countries]


def shorten(name: str) -> str:
    """「United Kingdom of Great Britain and Northern Ireland - Cayman Islands」の前半も短くする。"""
    if name in SHORT_NAMES:
        return SHORT_NAMES[name]
    head, sep, tail = name.partition(" - ")
    return SHORT_NAMES.get(head, head) + sep + tail


# 長い国名は、クエリの結果で読みやすいように短くする
SHORT_NAMES = {
    "United States of America": "United States",
    "United Kingdom of Great Britain and Northern Ireland": "United Kingdom",
    "Korea": "South Korea",
    "Democratic People's Republic of Korea": "North Korea",
}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--date", default="2025-06-30", help="取る日（YYYY-MM-DD、UTC）")
    args = parser.parse_args()

    raw = CACHE / f"ais-{args.date}.csv.zst"
    download(AIS_URL.format(year=args.date[:4], date=args.date), raw)
    mids = mid_countries()
    print(f"MID: {len(mids)} 件")

    con = duckdb.connect()
    con.execute("CREATE TEMP TABLE mid (mid INTEGER, country VARCHAR)")
    con.executemany("INSERT INTO mid VALUES (?, ?)", mids)
    # vessel_id に混ぜる乱数。保存しないので、vessel_id から MMSI には戻せない
    con.execute("SET VARIABLE salt = gen_random_uuid()::VARCHAR")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    con.execute(f"""
        COPY (
          WITH src AS (
            SELECT * FROM read_csv('{raw}', compression = 'zstd', header = true,
              types = {{'mmsi': 'VARCHAR', 'imo': 'VARCHAR', 'call_sign': 'VARCHAR', 'vessel_name': 'VARCHAR'}})
          ),
          vessel AS (
            SELECT mmsi, dense_rank() OVER (ORDER BY hash(mmsi || getvariable('salt'))) AS vessel_id
            FROM (SELECT DISTINCT mmsi FROM src)
          )
          SELECT
            -- 秒まで残すと、この列だけでファイルの 7 割（約 21MB）になるので分単位にする
            date_trunc('minute', s.base_date_time)     AS ts,
            hour(s.base_date_time)::TINYINT            AS hour,
            m.country                                  AS flag,
            v.vessel_id::INTEGER                       AS vessel_id,
            nullif(trim(s.vessel_name), '')            AS vessel_name,
            {VESSEL_KIND.replace('vessel_type', 's.vessel_type')} AS vessel_kind,
            s.length::SMALLINT                         AS length,
            -- DECIMAL にすると、ブラウザ（DOUBLE に変えて受け取る）と Lambda で型の表示が変わるので DOUBLE にする
            s.sog::DOUBLE                              AS sog,
            round(s.latitude, 2)::DOUBLE               AS lat,
            round(s.longitude, 2)::DOUBLE              AS lon
          FROM src s
          JOIN vessel v USING (mmsi)
          LEFT JOIN mid m ON m.mid = TRY_CAST(left(s.mmsi, 3) AS INTEGER)
          ORDER BY flag NULLS LAST, vessel_id, s.base_date_time
        ) TO '{OUT}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 2000000, PARQUET_VERSION V1)
    """)
    rows, vessels, first, last = con.execute(
        f"SELECT count(*), count(DISTINCT vessel_id), min(ts), max(ts) FROM '{OUT}'"
    ).fetchone()
    print(f"{OUT.relative_to(ROOT)}: {rows:,} 行、{vessels:,} 隻、{first} 〜 {last}（UTC）、{OUT.stat().st_size:,} B")


if __name__ == "__main__":
    main()
