# ログ調査のエージェント（Strands Agents ＋ DuckDB）

形式の違うログを、DuckDB で取り込まずにそのまま 1 本の SQL でつなぐ例です。エージェントに「5xx が増えたのはいつ、どのパス？ 直前に誰が何を変えた？」と聞くと、エージェントが SQL を書いて調べます。

![構成図](../../docs/log-mcp-architecture.png)

| 名前 | 中身 | 形式 |
| --- | --- | --- |
| `alb` | ALB のアクセスログ | スペース区切りの gzip（`AWSLogs/…/elasticloadbalancing/…/*.log.gz`） |
| `cloudtrail` | CloudTrail のログ | `{"Records":[...]}` の gzip の JSON（`AWSLogs/…/CloudTrail/…/*.json.gz`） |
| `owners` | 担当チームの表 | CSV（`service_owners.csv`） |

ログは `sample-logs/` にあります。架空の EC サイトの、本物と同じ形式・同じ置き場所の形で作ったサンプルです（`scripts/make_sample_logs.py`）。アカウント ID は AWS のドキュメントの例、IP アドレスは例示用の範囲だけを使っています。ビューの定義は `shared/log_views.sql` です。

## 動かす

必要なもの: [uv](https://docs.astral.sh/uv/)。エージェントを動かすときは、Amazon Bedrock を呼べる AWS の資格情報も要ります。

```sh
# エージェントに聞く（手元の DuckDB で sample-logs/ を読む。モデルは Bedrock の Claude）
uv run examples/log-agent/agent.py

# 問いを変える
uv run examples/log-agent/agent.py "404 が多いパスと、そのクライアントの User-Agent は？"

# モデルを使わずに SQL だけ流す
uv run examples/log-agent/agent.py --sql "SELECT path, count(*) AS n FROM alb WHERE elb_status_code >= 500 GROUP BY ALL ORDER BY n DESC"
```

- モデルは既定で `jp.anthropic.claude-sonnet-4-6`（東京）です。`--model` と `--region`、または環境変数 `BEDROCK_MODEL_ID` と `BEDROCK_REGION` で変えられます
- エージェントが書いた SQL は、画面に `─── query_logs ───` として出ます
- 問い・システムプロンプト・モデルの既定は `shared/log_agent.json` にあります。AWS の上のエージェント（AgentCore Harness）も同じものを使います（リポジトリの README の「エージェントのページ」）

DuckDB の CLI だけでも試せます。

```sh
duckdb -c ".read shared/log_views.sql" -c "FROM owners"
```

## AWS 版（当日のデモ）

同じツールを、AgentCore Gateway（MCP）の向こうの Lambda に置いた形です。Lambda は S3 のログを httpfs で取り込まずに読みます。CDK は `infra/lib/log-mcp-stack.ts` です。

```sh
npx cdk diff   DuckdbTryLogMcp -c only=log-mcp
npx cdk deploy DuckdbTryLogMcp -c only=log-mcp
# 消すとき: npx cdk destroy DuckdbTryLogMcp -c only=log-mcp

# 出力の GatewayUrl を渡す（Gateway は IAM 認証。手元の AWS の資格情報で SigV4 の署名をする）
uv run examples/log-agent/agent.py --gateway https://<id>.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/mcp
```

呼ぶ側には `bedrock-agentcore:InvokeGateway`（Gateway の ARN に絞る）が要ります。

## 自由な SQL の守り

エージェントが書く SQL をそのまま流すので、手元版と Lambda で同じ守り（`log-mcp/log_query.py`）を重ねています。

- 文が 1 つで、種類が SELECT のものだけを流す（`DESCRIBE`・`SUMMARIZE` は通る）
- ビューを作ったあとに、ログの置き場所の外を読めないようにする（`allowed_directories`、`enable_external_access = false`）。`/etc/passwd` や `/proc/self/environ`、別の S3 バケット、`https://` は Permission Error になる
- 設定を変えられないようにする（`lock_configuration = true`）。拡張もネットから入れない
- 20 秒で止める（`interrupt`）。返すのは 100 行まで
- 応答の大きさにも上限を付ける（リスト・MAP・構造体の要素は 50 個、値は全部で 2 万個、JSON は 100,000 バイトまで）。切ったときは `truncated` を true にし、`notes` に理由を書く
- Lambda の IAM ロールは、ログのバケットを読むことだけを許す

本番のログで使うなら、ログの中身（User-Agent など）に書かれた文によるプロンプトインジェクションや個人情報、ログが大きいときの読む量（日付のパスで絞る、Parquet にまとめ直す、Athena と使い分ける）も考えてください。
