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
```

## 気をつけること

- DuckDB Wasm は `@duckdb/duckdb-wasm@1.32.0`（中身は DuckDB v1.4.3）。eh のバンドルだけを自分のサイトから配り、Parquet の拡張も `custom_extension_repository` で自分のサイトから読む
- DuckDB Wasm の HTTP の読み方は `filesystem` の設定で明示している。既定のままだと Parquet を丸ごと読むことがあった
- Parquet は `PARQUET_VERSION V1` で書く（ブラウザの DuckDB 1.4 系で読めるように）
- `shared/queries.json` の SQL は、DuckDB 1.4（ブラウザ）と 2.0（Lambda）の両方で動く書き方にする
- `vite preview` は Range のリクエストにも gzip で丸ごと返すことがあるので、手元の確認は `npm run preview`（`scripts/serve.mjs`）を使う

## 現在の状況

- 2026-12-06: ページ・軽量モードの Lambda・CDK を作り、PR #2 を出した。Codex のレビューの指摘（P2 が 3 件、P3 が 1 件）を直した。`cdk diff --all -c domainName=duckdb.example.com`（仮のドメイン）まで流した。`ap-northeast-1` と `us-east-1` は bootstrap 済み
- 2026-12-06: AWS What's New の発表のデータ（reinvent.parquet）を外した。AWS のサイト規約が個人の利用だけを許しているため。配るデータは、ログインなしで公式の配布元から取れて、再配布してよいライセンスが明記されたものだけにする
- 2026-12-06: スライドに iframe で埋め込めるよう、CloudFront のヘッダーのポリシーを独自のもの（X-Frame-Options なし）に替えた。決めたサブドメインで `cdk diff` を出し直した
- 大きいほうのデータは未定で、乱数で作った仮のデータ（`scripts/make_dummy_big.py`）を置いている
- 残り: 大きいデータを決めてスクリプトとクエリを差し替える、AI が書いたクエリを書き直す、デプロイ、スマホの実機での確認
