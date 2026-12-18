# AGENTS.md

AI Builders Day 2026（2026-12-19）の LT「まだ間に合う！AI Builders Day から始める DuckDB 入門」で、会場の参加者がスマホや PC のブラウザから DuckDB を試すお試しのページです。決めたことは Issue #1 にあります。

## 運用ルール

- 作業の区切りごとに「現在の状況」を更新してコミットする
- このリポジトリは公開です。個人の情報、勤め先、AWS のアカウント ID や ARN、チャットの文脈を、コード・README・Issue・PR・コミットに書かない
- main に直接 push しない。`<種別>/<Issue番号>-<短い説明>` のブランチで作業し、PR から Issue を参照する。コミットメッセージは 1 行の日本語
- AWS のリソースを作る・変える操作（`cdk deploy`、`cdk bootstrap`、S3 へのアップロードなど）は、`cdk diff` の差分を人が確かめてから行う
- Python は uv で使う（`uv run scripts/...`、`uv run --with duckdb==2.0.1 python ...`）

## 構成

| 場所 | 中身 |
| --- | --- |
| `web/` | お試しのページ（Vite + TypeScript、フレームワークなし） |
| `shared/queries.json` | 用意したクエリの一覧。ページと Lambda の両方が読む |
| `shared/log_views.sql`・`shared/log_tool.json` | ログ調査のビュー（ALB・CloudTrail・担当チームの CSV）と、ツール `query_logs` の説明。Issue #3 |
| `log-mcp/` | ログ調査の Lambda（AgentCore Gateway のターゲット）。`log_query.py` は手元の例と共通 |
| `examples/log-agent/` | ログ調査のエージェント（Strands Agents）。手元版と AWS 版（`--gateway`） |
| `shared/log_agent.json` | ログ調査のエージェントの問い・システムプロンプト・モデル。Harness と手元の例が読む。Issue #6 |
| `log-agent-api/` | エージェントのページの中継の Lambda（Node.js、応答をストリーミング）。Harness を呼ぶ |
| `web/agent/` | エージェントのページ（`/agent/`、Basic 認証の内側） |
| `sample-logs/` | ログ調査のサンプル（`scripts/make_sample_logs.py` の出力。リポジトリに入れている） |
| `lambda/handler.py` | 軽量モードの Lambda。クエリの ID と数字だけを受け取る |
| `scripts/` | データを作るスクリプト、エンジンの準備（`engine.mjs`）、手元の配信（`serve.mjs`） |
| `public/data/` | 配る Parquet（スクリプトで作り、リポジトリには入れない） |
| `infra/` | AWS CDK（S3・CloudFront・ACM・Lambda） |

## よく使うコマンド

```sh
npm ci
npm run build          # 型チェック → エンジンの準備 → ビルド → wasm を br で圧縮
npm run api            # 軽量モードの API を手元で動かす（8787 番）
npm run preview        # dist/ を本番に近い形で配る（4173 番）
npx cdk synth -c domainName=<サブドメイン>
npx cdk diff DuckdbTryLogMcp -c only=log-mcp   # ログ調査の MCP（サイトとは別に作り・消す。dist/ が無くてもよい）
uv run examples/log-agent/agent.py --sql "FROM owners"   # ログ調査の手元の例（--sql ならモデルを使わない）
```

## 気をつけること

- DuckDB Wasm は `@duckdb/duckdb-wasm@1.32.0`（中身は DuckDB v1.4.3）。eh のバンドルだけを自分のサイトから配り、Parquet の拡張も `custom_extension_repository` で自分のサイトから読む
- DuckDB Wasm の HTTP の読み方は `filesystem` の設定で明示している。既定のままだと Parquet を丸ごと読むことがあった
- Parquet は `PARQUET_VERSION V1` で書く（ブラウザの DuckDB 1.4 系で読めるように）
- DuckDB Wasm は続けて読むと先読みを 16KB → 4MB と伸ばし、クエリをまたいで続く。行グループを細かくしても読む量はあまり減らないので、ファイルを小さくするほうが効く（README の「読んだ量の出し方」）
- `shared/queries.json` の SQL は、DuckDB 1.4（ブラウザ）と 2.0（Lambda）の両方で動く書き方にする
- duckdb 2.0 の Python では relation に `fetchmany()` が無い。先頭だけ取るときは `rel.limit(n).fetchall()`
- ログ調査の Lambda は httpfs の拡張（linux_arm64、約 26MB）をパッケージに入れて読む（`.cache/duckdb-extensions/` に取っておく）。Lambda の中ではネットから拡張を入れない
- AgentCore Gateway の L2 は、認証を指定しないと Cognito を作り、プロトコルを指定しないとツールの検索（semantic search）を付ける。どちらも明示している
- AgentCore Harness（`CfnHarness`、L2 は無い）は、`memory` を省くと Memory を作り、`allowedTools` を省くと組み込みの道具（shell など）も使わせる。どちらも明示している（`memory: { disabled: {} }`、`allowedTools: ['@logs']`）
- InvokeHarness には `bedrock-agentcore:InvokeHarness` と `InvokeAgentRuntime` の両方が要り、ドキュメントではどちらも Harness の ARN に効く。念のため `InvokeAgentRuntime` は裏の Runtime（`runtime/harness_duckdb_log_agent*`）にも許している（deploy のあとに確かめる）。セッション ID は 33〜100 文字（UUID でよい）
- `/agent/api/*` は POST で、CloudFront Functions が同じページからのものだけを通す（Origin と Sec-Fetch-Site）。関数 URL の OAC に POST するには、ブラウザが本文の SHA-256 を `x-amz-content-sha256` で送り、オリジンリクエストポリシーは `AllViewerExceptHostHeader` にする
- サイトとログ調査のスタックは値を直接参照しない。Harness の ARN は SSM（`/duckdb-try/log-agent/harness-arn`）を通す（`infra/lib/names.ts`）
- `/agent/` の Basic 認証の値は CloudFront の KeyValueStore（キー `authorization`）に deploy のあとで手で入れる。リポジトリに書かない
- このアカウントの Bedrock では `jp.anthropic.claude-sonnet-5-5` は使えなかった（AccessDenied）。手元の例の既定は `jp.anthropic.claude-sonnet-4-6`
- `vite preview` は Range のリクエストにも gzip で丸ごと返すことがあるので、手元の確認は `npm run preview`（`scripts/serve.mjs`）を使う
- 手元の AWS CLI（2.32）には `bedrock-agentcore-control get-harness` が無い。Harness の属性（裏の Runtime の ARN など）は `aws cloudcontrol get-resource --type-name AWS::BedrockAgentCore::Harness --identifier <Harness の ARN>` で読める
- Harness はプロンプトのキャッシュを使う。usage の `inputTokens` にはキャッシュの分（`cacheReadInputTokens`・`cacheWriteInputTokens`）が入らない。中継の Lambda で 3 つを足して入力として出し、内訳も送る
- エージェントの答え（Markdown）は `web/src/markdown.ts` で要素に組んで出す。モデルの出力を innerHTML に入れない
- ログ調査のサンプルは 2026-12-18 09:00〜18:00（日本時間）の分。システムプロンプトにこの期間を書いている（`shared/log_agent.json`）

## 現在の状況

- 2026-12-06: ページ・軽量モードの Lambda・CDK を作り、PR #2 を出した。Codex のレビューの指摘（P2 が 3 件、P3 が 1 件）を直した。`cdk diff --all -c domainName=duckdb.example.com`（仮のドメイン）まで流した。`ap-northeast-1` と `us-east-1` は bootstrap 済み
- 2026-12-06: AWS What's New の発表のデータ（reinvent.parquet）を外した。AWS のサイト規約が個人の利用だけを許しているため。配るデータは、ログインなしで公式の配布元から取れて、再配布してよいライセンスが明記されたものだけにする
- 2026-12-06: スライドに iframe で埋め込めるよう、CloudFront のヘッダーのポリシーを独自のもの（X-Frame-Options なし）に替えた。決めたサブドメインで `cdk diff` を出し直した
- 2026-12-06: データを NOAA の AIS（2025-06-30 の 1 日分、919 万行、14.5MB）に決めた（`scripts/fetch_ais.py`）。MMSI・IMO・コールサインを外し、緯度経度は 0.01°、時刻は分単位に丸める。ページは集計だけを見せる。出典と「NOAA の公式データではなく加工したもの」をページと README に書いた。用意したクエリ 10 本と、サブエージェントが書いた AI のクエリ 3 本を入れた
- 2026-12-08: PR のブランチの履歴から reinvent.parquet を消した（force push 済み）。本番のサブドメインに `cdk deploy --all` した。ヘッドレスの Chrome（スマホの画面・Fast 4G）で、本番のページを確かめた
  - 準備中のボタンは Lambda で返る。準備 OK まで約 8 秒
  - 用意したクエリ 10 本と AI のクエリ 3 本が、ブラウザと Lambda の両方で動く
  - 外部のサイトには行かない。別オリジンの iframe の中でも動く
- 2026-12-08: 準備のあいだ（Fast 4G・CPU 4 倍遅くで約 9 秒）に、端末の画面の先頭にデータの概要（`web/index.html` の `.intro`）、ヘッダーに準備の進み具合のバーを出すようにした。概要は畳まずに残す（畳むと端末の画面が上にずれるのと、列の名前を見返せるように）。準備の内訳はプログラム 1.6 秒・本体 5.8 秒・起動 0.1 秒・拡張 0.9 秒で、バーの割り振りはこの比に合わせた（`web/src/main.ts` の `STEPS`）
- 2026-12-08: 「スマホで見にくい」とのことで概要を削った。残すのは題・AIS の 1 文・数字の 1 行だけで、列の意味は `<details>` で閉じておく（開くとスマホでは 1 列）。「このあと試せること」は消し、ボタンの上の題はデータが 1 つのときは出さない（概要と重なるため）。入力欄の案内は「SQL を書いて実行」にした。390×664（iPhone の Safari の見える高さに近い）で、最初の画面にボタンの 2 段目まで入る
- 2026-12-08: ヘッダーの文字を「準備中 64%」「準備 OK」だけにした（スマホで 1 行に収めるため）。段階の名前とバージョンは出さず、どこで動くかは端末の画面の「準備ができました」の行で伝える。バーは残す
- 2026-12-08: 同じ Parquet をいろいろな DuckDB で読む構成図（`docs/architecture.drawio`・`.png`）を描いた。③ CLI と ④ uv の Python は、本番の URL のまま DuckDB 2.0.1 で読めた。⑧ は手元の CSV との JOIN を HTTPS の URL で確かめた。⑤ CloudShell・⑥ Athena・⑦ MCP と、⑧ の `s3://` は手元では試していない（MCP サーバーの起動と、自分の認証情報で S3 を読む試しは、自動モードの判定で止められた）。`aws login` の認証情報は、DuckDB の `credential_chain` では見つからなかった
- 2026-12-08: 構成図を AWS の構成図の描き方に直した（中身は同じ）。draw.io の AWS のアイコン（`mxgraph.aws4`）を使い、AWS Cloud の中に Region（ap-northeast-1）の枠を置く。CloudFront はリージョンに属さないので、Region の外・AWS Cloud の中に置いた。S3 の枠に「非公開」と鍵のアイコンを付けた。会場のスマホ・PC と手元の PC（③④⑦⑧）は AWS の枠の外。draw.io の書き出しはときどき止まるので、終わらないときは止めてやり直す
- 2026-12-13: ログ調査の MCP（Issue #3）を調べて、設計案を Issue に書いた。置き場所は AgentCore Gateway ＋ Lambda（Runtime はセッションの扱いで課金が膨らみやすい）、受け口は IAM 認証、ツールは自由な SQL を受ける 1 本。ALB のアクセスログ・CloudTrail・担当チームの CSV を、ビュー（`shared/log_views.sql`）経由で 1 本の SQL で JOIN する。サンプルの生成（`scripts/make_sample_logs.py`）を作り、手元で JOIN（137ms）と自由な SQL の守り（SELECT だけ・`allowed_directories`・`enable_external_access = false`・`lock_configuration`・interrupt）を確かめた。S3 は手元の模擬サーバー（moto）で試しただけ
- 2026-12-13: ログ調査の MCP を作った（PR #4）。決めたこと: Lambda は S3 のログを httpfs で直接読む、サンプル（半分に減らして 3.2MB・3.7 万行）はリポジトリに入れる。構成図 `docs/log-mcp-architecture.drawio`・`.png` を描いた。手元の例（`examples/log-agent/agent.py`）を Bedrock（`jp.anthropic.claude-sonnet-4-6`）で 1 回流し、21 秒で筋書きどおりの答え（14:10 の checkout のデプロイ → 決済チーム）が出た。`cdk synth`・`cdk diff DuckdbTryLogMcp -c only=log-mcp` まで（deploy はまだ）
  - 次: diff を人が確かめてから deploy → 実機で Gateway の返り値（Lambda の dict が MCP の結果にどう出るか）、mcp-proxy-for-aws での接続、コールドスタートの秒数（httpfs の読み込みと S3 の 325 ファイル）を確かめる → デモの問いを何度か流して、ツールの説明とシステムプロンプトを詰める → 画面を録る
- 2026-12-13: PR #4 のレビュー（Codex、P2 が 2 件・P3 が 1 件）を直した。query_logs の応答に上限（リストなどの要素は 50 個、値は 2 万個、JSON は 100,000 バイト、Python への変換も時間の上限に入れる）を付けた。ログ調査のスタックは `-c only=log-mcp` のときだけ作る（サイトの diff・destroy で httpfs を取りに行かない）。サンプルの gzip の mtime を 0 に固定し、作り直しても同じバイト列になるようにした
- 2026-12-13: ログ調査のエージェントを AgentCore Harness に置き、サイトに `/agent/` のページを足した（Issue #6）。中継の Lambda は Node.js で応答をストリーミングし、守りは CloudFront Functions の Basic 認証（値は KeyValueStore）。PR #5 の Codex の P3（値の数の上限を行を足す前に見る）も直した。`cdk diff` は、サイト（本番のドメイン。本番の Parquet を公開の URL から取ってビルド）とログ調査のスタックの両方で流した（deploy はまだ）
  - 次: diff を人が確かめてから deploy（ログ調査 → サイト → KeyValueStore に値）→ 実機で確かめる: `jp.` の推論プロファイルが Harness で使えるか、CloudFront 経由のストリーミング、Basic 認証と OAC の署名の両立、Gateway の結果が Harness のストリームにどう出るか
- 2026-12-13: PR #7 の Codex のレビュー（P1 が 1 件・P2 が 3 件・P3 が 1 件）を直した。問い合わせを POST にして同じページからのものだけを通す、`InvokeAgentRuntime` を裏の Runtime にも許す、Harness の ARN のキャッシュを 1 分にする（見つからないときは読み直す）、SQL と結果を呼び出しの ID で対応させる、上限で止まったら「止まりました」にする。構成図 `docs/architecture-agent.drawio`・`.png` を描いた（PR #8）
- 2026-12-13: ログ調査のスタック（約 5 分）とサイト（約 3 分半）を deploy した。Basic 認証の値は乱数で作って KeyValueStore に入れ、値はリポジトリの外に置いた。本番で確かめたこと:
  - 守り: 認証なしは 401、API の GET は 405、別のオリジンからの POST は 403。お試しのページと軽量モードは今までどおり動く
  - デモの問いは 34 秒で、筋書きどおりの答え（14:10 の checkout:43 のデプロイ → 決済チーム）が出た。最初の文字まで約 11 秒。SQL は 4 往復で 7 本（同じターンに 2 本ずつ呼ぶ）
  - `jp.` の推論プロファイルは Harness で使えた。中継の Lambda の権限、CloudFront 経由の POST とストリーミングも動いた。Gateway の結果は、query_logs の JSON がそのまま文字で届く（行数と時間を出せた）
  - 裏の Runtime の名前は `harness_duckdb_log_agent-…` で、中継の Lambda の許可先と合う
  - 次: モデルが年を 2024 年と思い込み、1 往復むだにした（問いかシステムプロンプトに年を入れる）。答えに Markdown の `**` が出る（ページはそのまま表示する）。トークンの表示がキャッシュの分を数えていない
- 2026-12-14: Issue #11 の 3 つを直した（PR #12）。Codex のレビュー（P2 が 1 件・P3 が 2 件）も直した。deploy はまだ
  - 年の取り違え: システムプロンプトにログの期間と「年の無い日付（12/18 など）はこの日として読む」を書いた。中継の Lambda で今日の日付を添える案は、12/18 より前に試すと去年の日付と読まれるおそれがあるので採らなかった
  - Markdown の記号: ページで表示する。ライブラリは足さず、箇条書き・番号付き・見出し・太字・コード・コードのかたまり・区切り線だけを要素にする。答えの文字はモデルを呼ぶたびに別のかたまりで届くので、中継の Lambda でかたまりの間に空行を入れる（前の文に「- 」がつながると箇条書きにならない）
  - トークン数: 入力にキャッシュの読み書きの分を足し、「入力 24,310（うちキャッシュの読み 17,520・書き 6,780）」のように出す
  - 手元では、API の応答を手で作ったイベントに差し替えて表示を確かめた（HTML のタグは文字のまま出る）。README の画像も同じやり方で撮り直した
  - `cdk diff` は AWS のセッションが切れていて流していない。main とこのブランチを仮のアカウント ID で `cdk synth` して比べると、変わるのはログ調査の Harness の `SystemPrompt`、サイトの中継の Lambda のコード、`/agent/` のページのファイル（`agent/index.html` と `assets/agent-*`）だけ。証明書のスタックは変わらない
  - 次: `cdk diff` を人が確かめてから deploy（ログ調査 → サイト）→ 本番で同じ問いを流し、年の取り違えが無いこと・記号が出ないこと・トークン数を確かめる → スライドの答えの画面を撮り直す
- 2026-12-19: 発表の前日の夜に、ページを 2 つ直した（PR は Issue #13・#14）。deploy は発表者の確認のあと
  - Issue #13: お試しのページの「これから触るデータ」を `<details>` にして、見出しだけ出して畳んでおく
  - Issue #14: /agent/ で、エージェントが SQL の直前に書いた一言を、その SQL の見出しに移す。答えの頭に前置きが並ばなくなる。手元では API の応答を手で作ったイベントに差し替えて確かめた
  - 本番のページ（main の 66134b4）は 12/19 0:00 に確かめた。準備 OK まで約 3 秒、ボタンは 0.4〜0.8 秒、準備中は Lambda で 1.35 秒。デモの問いは 40 秒（1 本目の SQL は JSON の列の型のエラーで、2 本目で直した）と 26 秒。スライドに埋め込んだ iframe の /agent/ も、別のタブで Basic 認証を通したあとなら開けて、問いを流せた
- 残り: スマホの実機での確認、エージェントの問いとシステムプロンプトを詰める、デモの画面を録る
