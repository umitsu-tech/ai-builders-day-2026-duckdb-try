"""ログ調査の MCP のツール（query_logs）。AgentCore Gateway の Lambda ターゲットとして動く。

Gateway からは、ツールの引数（{"sql": "..."}）がそのまま event に入り、ツール名は
context.client_context.custom["bedrockAgentCoreToolName"] に「<ターゲット名>___<ツール名>」で入る。
S3 のログ（LOG_ROOT）を、DuckDB の httpfs で取り込まずに読む。守りは log_query.py を参照。

手元で動かすとき（sample-logs/ を読む）:
    uv run --with duckdb==2.0.1 python log-mcp/handler.py "SELECT count(*) FROM alb"
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from log_query import LogQuery

HERE = Path(__file__).resolve().parent
TOOL_NAME = "query_logs"
# Lambda では handler.py の隣に log_views.sql を置く。手元ではリポジトリの中を見る
VIEWS_PATH = next(p for p in (HERE / "log_views.sql", HERE.parent / "shared" / "log_views.sql") if p.exists())

_query: LogQuery | None = None


def query() -> LogQuery:
    """接続は 1 つ作って使い回す（温かいあいだは、DuckDB が読んだファイルをキャッシュしている）。"""
    global _query
    if _query is None:
        on_lambda = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))
        _query = LogQuery(
            os.environ.get("LOG_ROOT") or str(HERE.parent / "sample-logs"),
            VIEWS_PATH.read_text(encoding="utf-8"),
            threads=int(os.environ.get("DUCKDB_THREADS", "4")),
            memory_limit=os.environ.get("DUCKDB_MEMORY_LIMIT", "1GB"),
            timeout_seconds=float(os.environ.get("SQL_TIMEOUT_SECONDS", "20")),
            extension_directory=str(HERE / "duckdb_extensions") if on_lambda else None,
            temp_directory="/tmp/duckdb" if on_lambda else None,
        )
    return _query


def tool_name(context) -> str:
    custom = getattr(getattr(context, "client_context", None), "custom", None) or {}
    return str(custom.get("bedrockAgentCoreToolName", TOOL_NAME)).split("___", 1)[-1]


def handler(event, context):
    name = tool_name(context)
    if name != TOOL_NAME:
        return {"error": f"unknown tool: {name}"}
    sql = (event or {}).get("sql")
    if not isinstance(sql, str) or not sql.strip():
        return {"error": "sql に SQL を 1 文入れてください"}
    return query().run(sql)


if __name__ == "__main__":
    print(json.dumps(handler({"sql": sys.argv[1]}, None), ensure_ascii=False, indent=1))
