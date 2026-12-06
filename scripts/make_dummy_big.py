# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==2.0.1"]
# ///
"""大きいデータが決まるまでの仮のデータ（300 万行）を作る。

使い方:
    uv run scripts/make_dummy_big.py

乱数で作った架空の乗車記録。列ごとに読む量が違うことを確かめるため、
大きい文字列の列（note）を混ぜてある。本番のデータが決まったら差し替える。
"""

from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "data" / "big.parquet"

con = duckdb.connect()
con.execute("SELECT setseed(0.42)")
con.execute(
    f"""
    COPY (
        SELECT
            i AS id,
            TIMESTAMP '2026-01-01' + to_seconds((i * 10)::BIGINT) AS pickup_at,
            hour(pickup_at)::TINYINT AS hour,
            ['Shinjuku', 'Shibuya', 'Ginza', 'Ueno', 'Shinagawa', 'Ikebukuro'][1 + (random() * 6)::INT % 6] AS area,
            round(1 + random() * 20, 1) AS distance_km,
            round(500 + random() * 6000) :: INT AS fare_yen,
            md5(i::VARCHAR) AS note
        FROM range(3000000) AS t(i)
    ) TO '{OUT}' (FORMAT parquet, COMPRESSION zstd, PARQUET_VERSION V1)
    """
)
count = con.execute(f"SELECT count(*) FROM '{OUT}'").fetchone()[0]
print(f"{OUT.relative_to(ROOT)}: {count:,} 行, {OUT.stat().st_size:,} B")
