# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "strands-agents>=1.69.0",
#   "duckdb==2.0.1",
#   "mcp-proxy-for-aws>=2.0.1",
# ]
# ///
"""ログ調査のエージェント（Strands Agents）。ALB のアクセスログ・CloudTrail・担当チームの表を、DuckDB の SQL で調べる。

手元版（sample-logs/ を手元の DuckDB で読む。モデルは Amazon Bedrock）:
    uv run examples/log-agent/agent.py
    uv run examples/log-agent/agent.py "きのうの 404 はどのパスが多い？"

AWS 版（AgentCore Gateway の MCP のツールで、S3 のログを Lambda の DuckDB が読む）:
    uv run examples/log-agent/agent.py --gateway https://<id>.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/mcp

モデルを使わずに SQL だけ流す:
    uv run examples/log-agent/agent.py --sql "SELECT path, count(*) FROM alb WHERE elb_status_code >= 500 GROUP BY ALL"
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "log-mcp"))  # Lambda と同じ log_query.py を使う

from log_query import LogQuery  # noqa: E402

TOOL = json.loads((ROOT / "shared" / "log_tool.json").read_text(encoding="utf-8"))
QUESTION = "12/18 の午後に 5xx が増えたらしい。いつから、どのパスで、その直前に誰が何を変えた？ 担当チームと連絡先も教えて"
SYSTEM_PROMPT = """あなたは Web サイトの障害を調べる担当です。query_logs で SQL を書いてログを調べ、日本語で短く答えてください。
- できるだけ少ない回数で調べる。ALB のアクセスログ・CloudTrail・担当チームの表は、1 本の SQL で JOIN できる
- 時刻は日本時間で答える
- 根拠になった数字（件数・時刻）と、変更した人やロール、変更の中身を添える
- 答えは箇条書きで 6 行くらいまでにする（表や絵文字は使わない。会場の画面で読めるように）"""
DEFAULT_MODEL = "jp.anthropic.claude-sonnet-4-6"  # 東京（ap-northeast-1）の推論プロファイル
DEFAULT_REGION = "ap-northeast-1"


def local_query() -> LogQuery:
    return LogQuery(str(ROOT / "sample-logs"), (ROOT / "shared" / "log_views.sql").read_text(encoding="utf-8"))


def local_tool():
    """Lambda と同じ説明・同じ守りのツールを、手元の DuckDB で動かす。"""
    from strands import tool

    query = local_query()

    @tool(name=TOOL["name"], description=TOOL["description"])
    def query_logs(sql: str) -> str:
        """ログに SQL を流す。

        Args:
            sql: 流す SQL（DuckDB の方言。SELECT の 1 文）
        """
        return json.dumps(query.run(sql), ensure_ascii=False)

    return query_logs


def gateway_tool(url: str, region: str):
    """AgentCore Gateway の MCP に、手元の AWS の資格情報で署名（SigV4）してつなぐ。"""
    from mcp_proxy_for_aws.client import aws_iam_streamablehttp_client
    from strands.tools.mcp import MCPClient

    return MCPClient(lambda: aws_iam_streamablehttp_client(endpoint=url, aws_region=region, aws_service="bedrock-agentcore"))


def show_tool_call(event) -> None:
    """会場の画面に、エージェントが書いた SQL を出す。"""
    sql = (event.tool_use.get("input") or {}).get("sql", "")
    print(f"\n\n─── {event.tool_use['name']} ───\n{sql}\n───", flush=True)


def show_tool_result(event) -> None:
    """結果の行数と時間だけを出す（中身はエージェントが読んで答える）。"""
    try:
        body = json.loads(event.result["content"][0]["text"])
    except (KeyError, IndexError, TypeError, ValueError):
        return
    if "error" in body:
        print(f"→ エラー: {body['error'][:200]}\n", flush=True)
    else:
        print(f"→ {body.get('row_count')} 行（{body.get('elapsed_ms')} ms）\n", flush=True)


def run_sql(sql: str) -> None:
    result = local_query().run(sql)
    if "error" in result:
        sys.exit(result["error"])
    print("\t".join(c["name"] for c in result["columns"]))
    for row in result["rows"]:
        print("\t".join("" if v is None else str(v) for v in row))
    print(f"（{result['row_count']} 行、{result['elapsed_ms']} ms{'、続きあり' if result['truncated'] else ''}）")


def main() -> None:
    parser = argparse.ArgumentParser(description="ログ調査のエージェント（Strands Agents ＋ DuckDB）")
    parser.add_argument("question", nargs="?", default=QUESTION, help="エージェントへの問い")
    parser.add_argument("--gateway", help="AgentCore Gateway の MCP の URL（付けると AWS 版）")
    parser.add_argument("--gateway-region", default="ap-northeast-1")
    parser.add_argument("--model", default=os.environ.get("BEDROCK_MODEL_ID", DEFAULT_MODEL))
    parser.add_argument("--region", default=os.environ.get("BEDROCK_REGION", DEFAULT_REGION), help="Bedrock のリージョン")
    parser.add_argument("--sql", help="モデルを使わずに、この SQL を手元の DuckDB で流す")
    args = parser.parse_args()
    if args.sql:
        run_sql(args.sql)
        return

    from strands import Agent
    from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent
    from strands.models import BedrockModel

    tools = [gateway_tool(args.gateway, args.gateway_region)] if args.gateway else [local_tool()]
    agent = Agent(
        model=BedrockModel(model_id=args.model, region_name=args.region),
        tools=tools,
        system_prompt=SYSTEM_PROMPT,
    )
    agent.add_hook(show_tool_call, BeforeToolCallEvent)
    agent.add_hook(show_tool_result, AfterToolCallEvent)
    print(f"問い: {args.question}\n", flush=True)
    agent(args.question)
    print()


if __name__ == "__main__":
    main()
