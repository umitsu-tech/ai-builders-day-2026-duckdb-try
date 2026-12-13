import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as cdk from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

const ROOT = resolve(import.meta.dirname, '../..');
const SAMPLE_LOGS = join(ROOT, 'sample-logs');

/** log-mcp/requirements.txt の duckdb の版（拡張は同じ版のものしか読めない） */
const DUCKDB_VERSION = (() => {
  const match = readFileSync(join(ROOT, 'log-mcp/requirements.txt'), 'utf8').match(/^duckdb==([\d.]+)$/m);
  if (!match) throw new Error('log-mcp/requirements.txt に duckdb==<版> がありません');
  return `v${match[1]}`;
})();

/**
 * S3 を読む httpfs の拡張（Lambda の arm64 用）を取ってくる。.cache/ に置き、2 回目からは取りに行かない。
 * Lambda の中ではネットから拡張を入れないので、パッケージに入れておく。
 */
function httpfsExtension(): string {
  const cached = join(ROOT, '.cache/duckdb-extensions', DUCKDB_VERSION, 'linux_arm64/httpfs.duckdb_extension');
  if (!existsSync(cached)) {
    const url = `http://extensions.duckdb.org/${DUCKDB_VERSION}/linux_arm64/httpfs.duckdb_extension.gz`;
    const gz = execFileSync('curl', ['-fsSL', url], { maxBuffer: 64 * 1024 * 1024 });
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, gunzipSync(gz));
  }
  return cached;
}

/**
 * ログ調査の Lambda の中身を、Docker を使わずに uv で組み立てる。
 * Lambda（arm64・Python 3.13）向けの duckdb の wheel、handler.py・log_query.py・log_views.sql、httpfs の拡張を置く。
 */
class LogMcpBundling implements cdk.ILocalBundling {
  tryBundle(outputDir: string): boolean {
    execFileSync(
      'uv',
      [
        'pip',
        'install',
        '--quiet',
        '--target',
        outputDir,
        '--python-platform',
        'aarch64-manylinux_2_28',
        '--python-version',
        '3.13',
        '--only-binary',
        ':all:',
        '-r',
        join(ROOT, 'log-mcp/requirements.txt'),
      ],
      { stdio: 'inherit' },
    );
    for (const file of ['handler.py', 'log_query.py']) {
      copyFileSync(join(ROOT, 'log-mcp', file), join(outputDir, file));
    }
    copyFileSync(join(ROOT, 'shared/log_views.sql'), join(outputDir, 'log_views.sql'));
    // DuckDB は <extension_directory>/<版>/<プラットフォーム>/ から拡張を探す
    const extensionDir = join(outputDir, 'duckdb_extensions', DUCKDB_VERSION, 'linux_arm64');
    mkdirSync(extensionDir, { recursive: true });
    copyFileSync(httpfsExtension(), join(extensionDir, 'httpfs.duckdb_extension'));
    return true;
  }
}

interface ToolSchemaJson {
  type: string;
  description?: string;
  properties?: Record<string, ToolSchemaJson>;
  required?: string[];
  items?: ToolSchemaJson;
}

/** shared/log_tool.json の inputSchema を、CDK の型に写す */
function toSchema(json: ToolSchemaJson): agentcore.SchemaDefinition {
  return {
    type: agentcore.SchemaDefinitionType.of(json.type),
    description: json.description,
    properties: json.properties
      ? Object.fromEntries(Object.entries(json.properties).map(([key, value]) => [key, toSchema(value)]))
      : undefined,
    required: json.required,
    items: json.items ? toSchema(json.items) : undefined,
  };
}

/**
 * ログ調査の MCP（AgentCore Gateway ＋ Lambda の DuckDB）。Issue #3。
 * サンプルのログ（sample-logs/）を非公開の S3 に置き、Lambda がそれを httpfs で取り込まずに読む。
 * Gateway の受け口は IAM 認証（SigV4）。呼べるのは bedrock-agentcore:InvokeGateway を持つ IAM の主体だけ。
 */
export class LogMcpStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    if (!existsSync(join(SAMPLE_LOGS, 'service_owners.csv'))) {
      throw new Error('sample-logs/ がありません。uv run scripts/make_sample_logs.py で作ってください');
    }
    const tool = JSON.parse(readFileSync(join(ROOT, 'shared/log_tool.json'), 'utf8')) as {
      name: string;
      description: string;
      inputSchema: ToolSchemaJson;
    };

    // ---- ログの置き場所（非公開。Lambda だけが読む） ----
    const bucket = new s3.Bucket(this, 'LogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 当日の夜に cdk destroy で中身ごと消す
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // 本物と同じ置き場所の形（AWSLogs/<アカウント>/elasticloadbalancing|CloudTrail/...）で置く
    new s3deploy.BucketDeployment(this, 'DeploySampleLogs', {
      sources: [s3deploy.Source.asset(SAMPLE_LOGS)],
      destinationBucket: bucket,
      memoryLimit: 512,
      logGroup: new logs.LogGroup(this, 'DeployLogs', {
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // ---- query_logs のツール（自由な SQL を受けるので、軽量モードの Lambda とは分ける） ----
    const fn = new lambda.Function(this, 'LogQueryFunction', {
      description: 'DuckDB log MCP: runs one SELECT over the sample ALB / CloudTrail logs in S3',
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(join(ROOT, 'log-mcp'), {
        // log_views.sql と httpfs は log-mcp/ の外にあるので、組み立てた結果の中身でハッシュを取る
        assetHashType: cdk.AssetHashType.OUTPUT,
        bundling: {
          image: lambda.Runtime.PYTHON_3_13.bundlingImage, // uv が使えるので使われない
          local: new LogMcpBundling(),
        },
      }),
      memorySize: 2048,
      timeout: cdk.Duration.seconds(30),
      // 同時に動く数の上限（デモで使う分だけ）
      reservedConcurrentExecutions: 2,
      environment: {
        LOG_ROOT: `s3://${bucket.bucketName}`,
        DUCKDB_THREADS: '8', // S3 の小さいファイルを並べて読む（待ちが多いので CPU の数より多くする）
        DUCKDB_MEMORY_LIMIT: '1GB',
        SQL_TIMEOUT_SECONDS: '20',
      },
      logGroup: new logs.LogGroup(this, 'LogQueryFunctionLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });
    // 読めるのはログのバケットだけ（DuckDB の allowed_directories と IAM の二重の守り）
    bucket.grantRead(fn);

    // ---- AgentCore Gateway（MCP の受け口） ----
    const gateway = new agentcore.Gateway(this, 'Gateway', {
      gatewayName: 'duckdb-log-mcp',
      description: 'DuckDB log investigation tools for the AI Builders Day 2026 demo',
      // 指定しないと Cognito の User Pool が作られる。デモは IAM 認証（SigV4）にする
      authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
      // 既定ではツールの検索（semantic search）が付くので、付けない形で明示する。セッションも使わない
      protocolConfiguration: agentcore.GatewayProtocol.mcp({
        instructions: 'Tools to investigate the sample web logs (ALB access logs, CloudTrail, team owners) with DuckDB SQL',
        supportedVersions: [
          agentcore.MCPProtocolVersion.MCP_2025_11_25,
          agentcore.MCPProtocolVersion.MCP_2025_06_18,
          agentcore.MCPProtocolVersion.MCP_2025_03_26,
        ],
      }),
    });
    // MCP のツール名は「logs___query_logs」になる（Lambda はその後ろを見る）
    gateway.addLambdaTarget('LogQueryTarget', {
      gatewayTargetName: 'logs',
      description: 'query_logs runs one SELECT with DuckDB',
      lambdaFunction: fn,
      toolSchema: agentcore.ToolSchema.fromInline([
        { name: tool.name, description: tool.description, inputSchema: toSchema(tool.inputSchema) },
      ]),
    });

    new cdk.CfnOutput(this, 'GatewayUrl', {
      value: gateway.gatewayUrl ?? '',
      description: 'examples/log-agent/agent.py --gateway に渡す MCP の URL',
    });
    new cdk.CfnOutput(this, 'LogBucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'LogQueryFunctionName', { value: fn.functionName });
  }
}
