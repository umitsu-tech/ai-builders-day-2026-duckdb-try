"""軽量モード: 用意したクエリだけを DuckDB で流して、結果を JSON で返す AWS Lambda。

受け取るのはクエリの ID（id）と数字の引数（n）だけで、自由な SQL は受け取らない。
SQL は shared/queries.json の決まった文で、n は整数で範囲に入ることを確かめてから埋める。

手元で動かすとき（npm run dev の /api はここへ転送される）:
    uv run --with duckdb==2.0.1 python lambda/handler.py
"""

from __future__ import annotations

import datetime
import decimal
import json
import os
import re
import time
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
# Lambda では handler.py の隣に queries.json と data/ を置く。手元ではリポジトリの中を見る
CATALOG_PATH = next(p for p in (HERE / "queries.json", HERE.parent / "shared" / "queries.json") if p.exists())
DATA_DIR = Path(os.environ.get("DATA_DIR") or next(p for p in (HERE / "data", HERE.parent / "public" / "data") if p.exists()))
CATALOG = json.loads(CATALOG_PATH.read_text())
QUERIES = {q["id"]: q for q in CATALOG["queries"]}
DATA_FILES = [d["file"] for d in CATALOG["datasets"]]
MAX_ROWS = 1000  # 用意したクエリはこれより少ない行しか返さない。超えたら先頭だけを返す
NUMBER = re.compile(r"-?\d{1,6}")

_con: duckdb.DuckDBPyConnection | None = None


class BadRequest(Exception):
    pass


def connection() -> duckdb.DuckDBPyConnection:
    """DuckDB の接続を 1 つ作って使い回す（Lambda の実行環境が温かいあいだは再利用される）。"""
    global _con
    if _con is None:
        con = duckdb.connect(
            config={
                "threads": 2,
                "memory_limit": "512MB",
                "home_directory": "/tmp",  # Lambda で書き込めるのは /tmp だけ
                "temp_directory": "/tmp/duckdb",
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
            }
        )
        # 念のための守り: data/ の外のファイルや外部への通信を許さず、設定も変えられないようにする
        con.execute(f"SET allowed_directories = ['{DATA_DIR}', '/tmp/duckdb']")
        con.execute("SET enable_external_access = false")
        con.execute("SET lock_configuration = true")
        _con = con
    return _con


def build_sql(params: dict[str, str]) -> tuple[str, dict]:
    """クエリの ID と数字を確かめて、流す SQL を組み立てる。"""
    query = QUERIES.get(params.get("id", ""))
    if query is None:
        raise BadRequest("unknown query id")
    spec = query.get("param")
    raw = params.get("n")
    if spec is None:
        if raw is not None:
            raise BadRequest("this query takes no number")
        return query["sql"], query
    if raw is None:
        n = spec["default"]
    else:
        if not NUMBER.fullmatch(raw):
            raise BadRequest("n must be an integer")
        n = int(raw)
    if not spec["min"] <= n <= spec["max"]:
        raise BadRequest(f"n must be between {spec['min']} and {spec['max']}")
    # n は範囲を確かめた整数なので、文字列として埋めても SQL を書き換えられない
    return query["sql"].replace("{n}", str(n)), query


def localize(sql: str) -> str:
    """SQL の 'reinvent.parquet' のようなファイル名を、data/ の絶対パスに置き換える。"""
    for file in DATA_FILES:
        sql = sql.replace(f"'{file}'", f"'{DATA_DIR / file}'")
    return sql


def to_json_value(value):
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, datetime.datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (list, tuple)):
        return [to_json_value(v) for v in value]
    if isinstance(value, dict):
        return {str(k): to_json_value(v) for k, v in value.items()}
    return str(value)


def run(params: dict[str, str]) -> dict:
    sql, query = build_sql(params)
    started = time.perf_counter()
    rel = connection().sql(localize(sql))
    columns = [{"name": name, "type": str(t)} for name, t in zip(rel.columns, rel.types)]
    rows = rel.limit(MAX_ROWS + 1).fetchall()
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    return {
        "id": query["id"],
        "sql": sql,
        "columns": columns,
        "rows": [[to_json_value(v) for v in row] for row in rows[:MAX_ROWS]],
        "truncated": len(rows) > MAX_ROWS,
        "elapsed_ms": elapsed_ms,
    }


def response(status: int, body: dict, cache_seconds: int) -> dict:
    return {
        "statusCode": status,
        "headers": {
            "content-type": "application/json; charset=utf-8",
            # 同じ id と n の結果は CloudFront で使い回して、Lambda の呼び出しを減らす
            "cache-control": f"public, max-age={cache_seconds}",
        },
        "body": json.dumps(body, ensure_ascii=False),
    }


def handler(event, _context):
    method = event.get("requestContext", {}).get("http", {}).get("method", "GET")
    if method not in ("GET", "HEAD"):
        return response(405, {"error": "method not allowed"}, 0)
    try:
        return response(200, run(event.get("queryStringParameters") or {}), 300)
    except BadRequest as e:
        return response(400, {"error": str(e)}, 60)
    except duckdb.Error as e:
        print(f"query failed: {params_for_log(event)} {e!r}")
        return response(500, {"error": "query failed"}, 0)


def params_for_log(event) -> str:
    return json.dumps(event.get("queryStringParameters") or {}, ensure_ascii=False)[:200]


if __name__ == "__main__":
    # 手元で動かすための小さな HTTP サーバー（Lambda では使わない）
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from urllib.parse import parse_qsl, urlsplit

    class Local(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            if url.path != "/api/query":
                self.send_error(404)
                return
            res = handler(
                {"requestContext": {"http": {"method": "GET"}}, "queryStringParameters": dict(parse_qsl(url.query))},
                None,
            )
            body = res["body"].encode()
            self.send_response(res["statusCode"])
            for k, v in res["headers"].items():
                self.send_header(k, v)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    port = int(os.environ.get("PORT", "8787"))
    print(f"軽量モードの API を http://localhost:{port}/api/query で動かしています（data: {DATA_DIR}）")
    ThreadingHTTPServer(("127.0.0.1", port), Local).serve_forever()
