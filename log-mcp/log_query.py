"""ログ調査のツール（query_logs）の中身。DuckDB で、ログのビュー（shared/log_views.sql）に SQL を流す。

AWS の Lambda（log-mcp/handler.py）と、手元の例（examples/log-agent/agent.py）の両方が使う。
エージェントが書く自由な SQL を受けるので、守りを重ねる:
- 文が 1 つで、種類が SELECT のものだけを流す（DESCRIBE・SUMMARIZE も SELECT として通る）
- ビューを作ったあとに、ログの置き場所の外を読めないようにし（allowed_directories と
  enable_external_access）、設定も変えられないようにする（lock_configuration）
- 時間（interrupt）・行数・メモリ・スレッドに上限を付ける
- 応答の大きさにも上限を付ける（文字列の長さ、リストなどの要素の数、JSON 全体のバイト数）。
  1 行に大きなリストを返す SQL（SELECT range(1000000) など）でも、Lambda の応答の上限（6MB）に届かないように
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
MAX_ITEMS = 50  # 1 つのリスト・MAP・構造体から返す要素の数
MAX_VALUES = 20_000  # 1 回の応答で返す値の数（入れ子の中も数える）
MAX_RESULT_BYTES = 100_000  # 応答の JSON の大きさ。Lambda の応答の上限（6MB）より十分小さく、モデルが読める量にする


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
        """SQL を 1 本流して、列と行を返す。失敗したときは error に理由を入れて返す（エージェントが読んで直せるように）。

        結果は 1 行ずつ取り出し、行数・値の数・バイト数のどれかが上限に届いたらそこで切る。
        切ったときは truncated を true にし、notes に理由を書く。
        """
        started = time.perf_counter()
        cur = self.con.cursor()  # 呼び出しごとに分ける（同時に呼ばれても混ざらない。設定とビューは共通）
        # タイマーは取り出し終わるまで動かしておく（DuckDB は 1 行ずつ取り出すときに計算を進めるので、そこも時間の上限に入れる）
        timer = threading.Timer(self.timeout_seconds, cur.interrupt)
        shrink = Shrinker()
        rows: list[list] = []
        truncated = False
        try:
            statements = cur.extract_statements(sql)
            if len(statements) != 1:
                return self._error(sql, started, f"SQL は 1 回に 1 文だけです（{len(statements)} 文ありました）")
            if statements[0].type != duckdb.StatementType.SELECT:
                return self._error(sql, started, f"SELECT だけを流せます（{statements[0].type.name} は流せません）")
            timer.start()
            cur.execute(sql)
            columns = [{"name": d[0], "type": str(d[1])} for d in cur.description]
            bytes_left = MAX_RESULT_BYTES - json_size(columns)
            if bytes_left < MAX_RESULT_BYTES // 2:
                return self._error(sql, started, f"列が多すぎます（{len(columns):,} 列）。列を絞ってください")
            while (row := cur.fetchone()) is not None:
                if len(rows) == self.max_rows:
                    truncated = True
                    shrink.notes.append(f"先頭の {self.max_rows} 行で切りました。続きは集計や WHERE で絞ってください")
                    break
                values = [shrink(v) for v in row]
                # 値の数の上限に届かない行だけを足す（届いた行は "…" で埋まっているので外す）
                if shrink.values_left < 0:
                    truncated = True
                    shrink.notes.append(
                        f"値が {MAX_VALUES:,} 個を超えるので、先頭の {len(rows)} 行で切りました。列や行を絞ってください"
                    )
                    break
                bytes_left -= json_size(values) + 1
                if bytes_left < 0:
                    truncated = True
                    shrink.notes.append(
                        f"応答が {MAX_RESULT_BYTES:,} バイトを超えるので、先頭の {len(rows)} 行で切りました。列や行を絞ってください"
                    )
                    break
                rows.append(values)
                # Python の値に移す時間には DuckDB の interrupt が効かないので、1 行ごとに時間を見る
                if time.perf_counter() - started > self.timeout_seconds:
                    truncated = True
                    shrink.notes.append(f"{self.timeout_seconds:g} 秒を超えたので、{len(rows)} 行目で切りました。列や行を絞ってください")
                    break
        except duckdb.InterruptException:
            return self._error(sql, started, f"{self.timeout_seconds:g} 秒で止めました。期間や列を絞ってください")
        except duckdb.Error as e:
            return self._error(sql, started, str(e)[:1000])
        finally:
            timer.cancel()
            cur.close()
        result = {
            "columns": columns,
            "rows": rows,
            "row_count": len(rows),
            "truncated": truncated or shrink.cut_items,  # 長い文字列を切っただけのときは notes だけに書く
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        }
        notes = shrink.summary()
        if notes:
            result["notes"] = notes
        log({"sql": sql, "rows": result["row_count"], "truncated": result["truncated"], "elapsed_ms": result["elapsed_ms"]})
        return result

    def _error(self, sql: str, started: float, message: str) -> dict:
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        log({"sql": sql, "error": message, "elapsed_ms": elapsed_ms})
        return {"error": message, "elapsed_ms": elapsed_ms}


class Shrinker:
    """結果の値を JSON にできる形にしながら、長い文字列と、要素の多いリスト・MAP・構造体を切る。"""

    def __init__(self) -> None:
        self.values_left = MAX_VALUES
        self.cut_strings = False
        self.cut_items = False
        self.notes: list[str] = []

    def __call__(self, value):
        self.values_left -= 1
        if self.values_left < 0:
            return "…"
        if value is None or isinstance(value, (bool, int, float)):
            return value
        if isinstance(value, str):
            if len(value) <= MAX_CELL_CHARS:
                return value
            self.cut_strings = True
            return value[:MAX_CELL_CHARS] + "…"
        if isinstance(value, datetime.datetime):
            return value.isoformat(sep=" ")
        if isinstance(value, (datetime.date, datetime.time)):
            return value.isoformat()
        if isinstance(value, decimal.Decimal):
            return str(value)
        if isinstance(value, (list, tuple)):
            items = [self(v) for v in value[:MAX_ITEMS]]
            if len(value) > MAX_ITEMS:
                self.cut_items = True
                items.append(f"…（残り {len(value) - MAX_ITEMS:,} 個）")
            return items
        if isinstance(value, dict):
            entries = list(value.items())
            out = {str(k): self(v) for k, v in entries[:MAX_ITEMS]}
            if len(entries) > MAX_ITEMS:
                self.cut_items = True
                out["…"] = f"残り {len(entries) - MAX_ITEMS:,} 個"
            return out
        return self(str(value))

    def summary(self) -> list[str]:
        notes = list(self.notes)
        if self.cut_items:
            notes.append(f"要素が {MAX_ITEMS} 個を超えるリスト・MAP・構造体は、先頭の {MAX_ITEMS} 個だけを返しました")
        if self.cut_strings:
            notes.append(f"{MAX_CELL_CHARS} 文字を超える文字列は、先頭だけを返しました")
        return notes


def json_size(value) -> int:
    """JSON にしたときのバイト数。日本語を \\uXXXX にする書き方（いちばん長くなる）で数える。"""
    return len(json.dumps(value))


def log(entry: dict) -> None:
    """Lambda では CloudWatch Logs に残る。手元では LOG_QUERY_VERBOSE=1 のときだけ出す。"""
    if os.environ.get("AWS_LAMBDA_FUNCTION_NAME") or os.environ.get("LOG_QUERY_VERBOSE"):
        print(json.dumps({**entry, "sql": entry["sql"][:2000]}, ensure_ascii=False), flush=True)
