-- ログのファイルに名前（ビュー）を付けるだけ。取り込まずに、問い合わせのたびに元のファイルを読む。
-- パスは sample-logs/（scripts/make_sample_logs.py の出力）。AWS の Lambda では s3://<バケット>/ に置き換えて使う

-- ALB のアクセスログ（スペース区切り・二重引用符・gzip）。列は公式の表の 36 個。
-- 新しい列が末尾に足されても読めるように、足りない列は NULL にし（null_padding）、余る列は捨てる（strict_mode=false）
CREATE OR REPLACE VIEW alb AS
WITH raw AS (
  SELECT * FROM read_csv('sample-logs/AWSLogs/*/elasticloadbalancing/*/*/*/*/*.log.gz',
    delim = ' ', quote = '"', escape = '"', header = false, auto_detect = false,
    null_padding = true, strict_mode = false,
    columns = {
      'type': 'VARCHAR', 'time': 'VARCHAR', 'elb': 'VARCHAR', 'client_port': 'VARCHAR', 'target_port': 'VARCHAR',
      'request_processing_time': 'DOUBLE', 'target_processing_time': 'DOUBLE', 'response_processing_time': 'DOUBLE',
      'elb_status_code': 'INTEGER', 'target_status_code': 'VARCHAR', 'received_bytes': 'BIGINT', 'sent_bytes': 'BIGINT',
      'request': 'VARCHAR', 'user_agent': 'VARCHAR', 'ssl_cipher': 'VARCHAR', 'ssl_protocol': 'VARCHAR',
      'target_group_arn': 'VARCHAR', 'trace_id': 'VARCHAR', 'domain_name': 'VARCHAR', 'chosen_cert_arn': 'VARCHAR',
      'matched_rule_priority': 'VARCHAR', 'request_creation_time': 'VARCHAR', 'actions_executed': 'VARCHAR',
      'redirect_url': 'VARCHAR', 'error_reason': 'VARCHAR', 'target_port_list': 'VARCHAR',
      'target_status_code_list': 'VARCHAR', 'classification': 'VARCHAR', 'classification_reason': 'VARCHAR',
      'conn_trace_id': 'VARCHAR', 'transformed_host': 'VARCHAR', 'transformed_uri': 'VARCHAR',
      'request_transform_status': 'VARCHAR', 'ip_address': 'VARCHAR', 'target_error_code': 'VARCHAR',
      'elb_error_code': 'VARCHAR'
    })
)
SELECT
  time::TIMESTAMP AS time,                                            -- UTC
  type,
  split_part(client_port, ':', 1) AS client_ip,
  elb_status_code,
  target_status_code,
  split_part(request, ' ', 1) AS method,
  regexp_extract(split_part(request, ' ', 2), '^[a-z]+://[^/]+([^?]*)', 1) AS path,
  split_part(request, ' ', 2) AS url,
  user_agent,
  request_processing_time, target_processing_time, response_processing_time,
  received_bytes, sent_bytes,
  split_part(target_group_arn, '/', 2) AS target_group,
  split_part(target_port, ':', 1) AS target_ip,
  actions_executed,
  trace_id
FROM raw;

-- CloudTrail（{"Records":[...]} の gzip の JSON）。レコードの中身はサービスごとに違うので JSON のまま持ち、よく使う項目だけ列に出す
CREATE OR REPLACE VIEW cloudtrail AS
WITH raw AS (
  SELECT unnest(Records) AS r
  FROM read_json('sample-logs/AWSLogs/*/CloudTrail/*/*/*/*/*.json.gz', columns = {'Records': 'JSON[]'})
)
SELECT
  (r->>'eventTime')::TIMESTAMP AS event_time,                       -- UTC
  r->>'eventSource' AS event_source,
  r->>'eventName' AS event_name,
  r->>'awsRegion' AS aws_region,
  (r->>'readOnly')::BOOLEAN AS read_only,
  r->>'errorCode' AS error_code,
  r->'userIdentity'->>'type' AS identity_type,
  coalesce(nullif(regexp_extract(r->'userIdentity'->>'arn', 'assumed-role/(.+)$', 1), ''), r->'userIdentity'->>'userName', r->'userIdentity'->>'arn') AS actor,
  r->'userIdentity'->>'invokedBy' AS invoked_by,
  r->>'sourceIPAddress' AS source_ip,
  r->>'userAgent' AS user_agent,
  r->'requestParameters' AS request_parameters,
  r->'responseElements' AS response_elements,
  r AS record
FROM raw;

-- 担当チームの表（CSV）
CREATE OR REPLACE VIEW owners AS
SELECT * FROM read_csv('sample-logs/service_owners.csv');
