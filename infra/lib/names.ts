/**
 * スタックをまたいで使う名前。値は直接参照せず（Fn::ImportValue を使わず）、名前だけを決めておく。
 * サイトとログ調査のスタックを、それぞれ別に作り・消せるようにするため。
 */

/** ログ調査のエージェント（AgentCore Harness）の ARN を入れる SSM のパラメーター。中継の Lambda が動くときに読む */
export const HARNESS_ARN_PARAMETER = '/duckdb-try/log-agent/harness-arn';

/** ログ調査のエージェント（AgentCore Harness）の名前。裏の Runtime の名前（harness_<この名前>…）にもなるので、中継の Lambda の権限で使う */
export const HARNESS_NAME = 'duckdb_log_agent';
