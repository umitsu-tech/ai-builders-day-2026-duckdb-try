"""ログ調査のツール（query_logs）の中身。DuckDB で、ログのビュー（shared/log_views.sql）に SQL を流す。

AWS の Lambda（log-mcp/handler.py）と、手元の例（examples/log-agent/agent.py）の両方が使う。
エージェントが書く自由な SQL を受けるので、守りを重ねる:
- 文が 1 つで、種類が SELECT のものだけを流す（DESCRIBE・SUMMARIZE も SELECT として通る）
- ビューを作ったあとに、ログの置き場所の外を読めないようにし（allowed_directories と
  enable_external_access）、設定も変えられないようにする（lock_configuration）
- 時間（interrupt）・行数・メモリ・スレッドに上限を付ける
"""

from __future__ import annotations

import datetime
import decimal
import json
import os
import threading
import time

import duckdb

SAMPLE_PREFIX = "sample-logs/"  # log_views.sql の中のパス。root に置き換えて使う
MAX_CELL_CHARS = 500  # record（CloudTrail のレコード全体）のような長い値は切る


def quote(value: str) -> str:
    """SQL の文字列リテラルにする。"""
    return "'" + value.replace("'", "''") + "'"


class LogQuery:
    def __init__(
        self,
        root: str,
        views_sql: str,
        *,
        threads: int = 4,
        memory_limit: str = "1GB",
        max_rows: int = 100,
        timeout_seconds: float = 20.0,
        extension_directory: str | None = None,
        temp_directory: str | None = None,
    ):
        """root はログの置き場所（手元の sample-logs/ の絶対パスか、s3://<バケット>）。"""
        self.root = root.rstrip("/")
        self.max_rows = max_rows
        self.timeout_seconds = timeout_seconds
        config: dict[str, str | int | bool] = {
            "threads": threads,
            "memory_limit": memory_limit,
            # 拡張はネットから入れない（S3 を読む httpfs は Lambda のパッケージに入れておく）
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
        }
        if extension_directory:
            config["extension_directory"] = extension_directory
        if temp_directory:  # Lambda で書き込めるのは /tmp だけ
            config["home_directory"] = "/tmp"
            config["temp_directory"] = temp_directory
        con = duckdb.connect(config=config)
        if self.root.startswith("s3://"):
            con.execute("LOAD httpfs")
            self._create_s3_secret(con)
        con.execute(views_sql.replace(f"'{SAMPLE_PREFIX}", f"'{self.root}/"))
        # ここから先は、ログの置き場所の外を読めず、設定も変えられない
        con.execute(f"SET allowed_directories = [{quote(self.root + '/')}]")
        con.execute("SET enable_external_access = false")
        con.execute("SET lock_configuration = true")
        self.con = con

    def _create_s3_secret(self, con: duckdb.DuckDBPyConnection) -> None:
        """Lambda の環境変数の資格情報を、ログのバケットだけに効く SECRET にする。"""
        bucket = self.root.removeprefix("s3://").split("/", 1)[0]
        parts = [
            "TYPE s3",
            f"KEY_ID {quote(os.environ['AWS_ACCESS_KEY_ID'])}",
            f"SECRET {quote(os.environ['AWS_SECRET_ACCESS_KEY'])}",
            f"REGION {quote(os.environ.get('AWS_REGION', 'ap-northeast-1'))}",
            f"SCOPE {quote(f's3://{bucket}/')}",
        ]
        if token := os.environ.get("AWS_SESSION_TOKEN"):
            parts.append(f"SESSION_TOKEN {quote(token)}")
        con.execute(f"CREATE SECRET logs ({', '.join(parts)})")

    def run(self, sql: str) -> dict:
        """SQL を 1 本流して、列と行を返す。失敗したときは error に理由を入れて返す（エージェントが読んで直せるように）。"""
        started = time.perf_counter()
        cur = self.con.cursor()  # 呼び出しごとに分ける（同時に呼ばれても混ざらない。設定とビューは共通）
        timer = threading.Timer(self.timeout_seconds, cur.interrupt)
        try:
            statements = cur.extract_statements(sql)
            if len(statements) != 1:
                return self._error(sql, started, f"SQL は 1 回に 1 文だけです（{len(statements)} 文ありました）")
            if statements[0].type != duckdb.StatementType.SELECT:
                return self._error(sql, started, f"SELECT だけを流せます（{statements[0].type.name} は流せません）")
            timer.start()
            rel = cur.sql(sql)
            columns = [{"name": name, "type": str(t)} for name, t in zip(rel.columns, rel.types)]
            rows = rel.limit(self.max_rows + 1).fetchall()
        except duckdb.InterruptException:
            return self._error(sql, started, f"{self.timeout_seconds:g} 秒で止めました。期間や列を絞ってください")
        except duckdb.Error as e:
            return self._error(sql, started, str(e)[:1000])
        finally:
            timer.cancel()
            cur.close()
        result = {
            "columns": columns,
            "rows": [[to_json_value(v) for v in row] for row in rows[: self.max_rows]],
            "row_count": min(len(rows), self.max_rows),
            "truncated": len(rows) > self.max_rows,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        }
        log({"sql": sql, "rows": result["row_count"], "elapsed_ms": result["elapsed_ms"]})
        return result

    def _error(self, sql: str, started: float, message: str) -> dict:
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        log({"sql": sql, "error": message, "elapsed_ms": elapsed_ms})
        return {"error": message, "elapsed_ms": elapsed_ms}


def to_json_value(value):
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_CELL_CHARS else value[:MAX_CELL_CHARS] + "…"
    if isinstance(value, datetime.datetime):
        return value.isoformat(sep=" ")
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (list, tuple)):
        return [to_json_value(v) for v in value]
    if isinstance(value, dict):
        return {str(k): to_json_value(v) for k, v in value.items()}
    return to_json_value(str(value))


def log(entry: dict) -> None:
    """Lambda では CloudWatch Logs に残る。手元では LOG_QUERY_VERBOSE=1 のときだけ出す。"""
    if os.environ.get("AWS_LAMBDA_FUNCTION_NAME") or os.environ.get("LOG_QUERY_VERBOSE"):
        print(json.dumps({**entry, "sql": entry["sql"][:2000]}, ensure_ascii=False), flush=True)
