#!/usr/bin/env python3
"""ログ調査のデモ用に、ALB のアクセスログと CloudTrail のログを、本物と同じ形式・置き場所の形で作る。

筋書き（時刻は UTC。日本時間は +9 時間）:
  2026-12-18 00:00〜09:00 の、架空の EC サイト（shop.example.com）のログ。
  05:10 に GitHub Actions のロールが ECS の checkout サービスを新しいタスク定義（checkout:43）に更新し、
  05:12 ごろから /api/checkout の 5xx が増える。05:41 に当番の人がコンソールで checkout:42 に戻し、05:45 ごろに収まる。
  ほかの時間にも、エラーにつながらないデプロイや、読み取りだけの呼び出し、権限エラーなどが混ざる。

アカウント ID は AWS のドキュメントの例（123456789012）、IP アドレスは例示用の範囲（RFC 5737）と
プライベートの範囲だけを使う。人の名前やメールアドレスは入れない。

    uv run scripts/make_sample_logs.py            # sample-logs/ に作る
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import math
import random
import uuid
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

ACCOUNT = "123456789012"
REGION = "ap-northeast-1"
START = datetime(2026, 12, 18, 0, 0, tzinfo=timezone.utc)
END = START + timedelta(hours=9)
DEPLOY = START + timedelta(hours=5, minutes=10, seconds=24)
ROLLBACK = START + timedelta(hours=5, minutes=41, seconds=5)
INCIDENT = (START + timedelta(hours=5, minutes=12), START + timedelta(hours=5, minutes=45))

LB_NAME, LB_ID = "shop-alb", "50dc6c495c0c9188"
ELB = f"app/{LB_NAME}/{LB_ID}"
NODES = ["192.0.2.10", "192.0.2.20"]  # ALB のノード（インターネット向けなので公開の IP。例示用の範囲）
DOMAIN = "shop.example.com"
CERT_ARN = f"arn:aws:acm:{REGION}:{ACCOUNT}:certificate/0f3b6d2e-7c41-4b8a-9e15-2d6c8a4f1b37"
RUNNER_IP = "192.0.2.200"  # GitHub Actions のランナー
OFFICE_IP = "198.51.100.77"  # 当番の人の端末

# ターゲットグループ: 名前、ID、ポート、ルールの優先度、時間帯ごとのターゲットの IP
TARGET_GROUPS = {
    "web": ("shop-web", "6d0ecf831eec9f09", 8080, 0),
    "api": ("shop-api", "1a2b3c4d5e6f7a8b", 8080, 20),
    "checkout": ("shop-checkout", "73e2d6bc24d8a067", 8080, 10),
}
CHECKOUT_TARGETS = [  # (この時刻から, ターゲット)。デプロイで新しいタスクに入れ替わり、戻すとまた入れ替わる
    (START, ["10.0.20.11", "10.0.21.12"]),
    (START + timedelta(hours=5, minutes=12), ["10.0.20.57", "10.0.21.63"]),
    (START + timedelta(hours=5, minutes=43), ["10.0.20.88", "10.0.21.91"]),
]
API_TARGETS = [(START, ["10.0.30.21", "10.0.31.22"]), (START + timedelta(hours=1, minutes=58), ["10.0.30.45", "10.0.31.46"])]
WEB_TARGETS = [(START, ["10.0.10.11", "10.0.11.12"]), (START + timedelta(hours=7, minutes=13), ["10.0.10.31", "10.0.11.32"])]

# (メソッド, パスの形, ターゲットグループ, 重み)
ROUTES = [
    ("GET", "/", "web", 10),
    ("GET", "/products", "web", 8),
    ("GET", "/products/{id}", "web", 10),
    ("GET", "/static/app.3f9c1e.js", "web", 10),
    ("GET", "/static/style.8a1d07.css", "web", 8),
    ("GET", "/favicon.ico", "web", 2),
    ("GET", "/api/products?page={page}", "api", 10),
    ("GET", "/api/products/{id}", "api", 12),
    ("GET", "/api/cart", "api", 6),
    ("POST", "/api/cart/items", "api", 4),
    ("POST", "/api/login", "api", 2),
    ("GET", "/api/checkout", "checkout", 4),
    ("POST", "/api/checkout", "checkout", 4),
    ("POST", "/api/checkout/confirm", "checkout", 3),
    ("GET", "/wp-login.php", "web", 0.4),
    ("GET", "/.env", "web", 0.3),
]
USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0",
]
BOT_UA = "Mozilla/5.0 (compatible; ExampleScanner/1.0)"
CONSOLE_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"
CLI_UA = "aws-cli/2.31.4 md/awscrt#0.27.6 ua/2.1 os/linux#6.8.0-1036-azure md/arch#x86_64 lang/python#3.13.7 md/pyimpl#CPython exec-env#GitHubActions m/E,b cfg/retry-mode#standard md/installer#exe md/distrib#ubuntu.24 md/prompt#off md/command#ecs.update-service"


def ts_alb(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def ts_ct(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def hexstr(rng: random.Random, n: int) -> str:
    return "".join(rng.choice("0123456789abcdef") for _ in range(n))


def targets_at(table, t):
    current = table[0][1]
    for since, targets in table:
        if t >= since:
            current = targets
    return current


# ---------------------------------------------------------------- ALB のアクセスログ


def alb_lines(rng: random.Random) -> list[tuple[datetime, str, str]]:
    """(時刻, ノードの IP, 1 行) の一覧を返す。"""
    clients = [
        (f"{rng.choice(['198.51.100', '203.0.113'])}.{rng.randint(1, 254)}", rng.choice(USER_AGENTS), "TID_" + hexstr(rng, 32))
        for _ in range(400)
    ]
    weights = [w for *_, w in ROUTES]
    out = []
    t = START
    while t < END:
        hours = (t - START).total_seconds() / 3600
        rate = 0.8 + 0.45 * math.sin(math.pi * hours / 9) + (0.4 if 2.8 < hours < 4.2 else 0)  # 昼に増える（毎秒の件数）
        t += timedelta(seconds=rng.expovariate(rate))
        if t >= END:
            break
        method, path, group, _ = rng.choices(ROUTES, weights)[0]
        path = path.format(id=rng.randint(1000, 1999), page=rng.randint(1, 5))
        client_ip, ua, conn = rng.choice(clients)
        if path in ("/wp-login.php", "/.env"):
            ua = BOT_UA
        out.append(alb_entry(rng, t, method, path, group, client_ip, ua, conn))
    # http で来たものは https へ転送する（リスナーのルールで 301）
    for _ in range(60):
        t = START + timedelta(seconds=rng.uniform(0, (END - START).total_seconds()))
        out.append(redirect_entry(rng, t, rng.choice(clients)))
    return out


def alb_entry(rng, t, method, path, group, client_ip, ua, conn):
    tg_name, tg_id, port, priority = TARGET_GROUPS[group]
    table = {"web": WEB_TARGETS, "api": API_TARGETS, "checkout": CHECKOUT_TARGETS}[group]
    target_ip = rng.choice(targets_at(table, t))
    req_t = round(rng.uniform(0.0, 0.002), 3)
    resp_t = 0.0
    status = 200
    tgt_status = "200"
    sent = rng.randint(400, 3000)
    received = rng.randint(250, 900) if method == "GET" else rng.randint(600, 1800)
    if group == "web":
        tgt_t = round(rng.uniform(0.002, 0.03), 3)
        if path.startswith("/static/") and rng.random() < 0.35:
            status, tgt_status, sent = 304, "304", rng.randint(180, 260)
        elif path in ("/wp-login.php", "/.env"):
            status, tgt_status, sent = 404, "404", rng.randint(300, 420)
        elif path.startswith("/static/"):
            sent = rng.randint(20000, 160000)
    elif group == "api":
        tgt_t = round(rng.uniform(0.01, 0.15), 3)
        if path.startswith("/api/products/") and rng.random() < 0.03:
            status, tgt_status = 404, "404"
        elif path == "/api/login" and rng.random() < 0.1:
            status, tgt_status = 401, "401"
    else:
        tgt_t = round(rng.uniform(0.08, 0.4), 3)
    outcome = None
    if group == "checkout" and INCIDENT[0] <= t < INCIDENT[1] and rng.random() < 0.5:
        outcome = rng.choices(["500", "502", "504"], [55, 35, 10])[0]
    elif rng.random() < 0.0005:  # ふだんからまれに起きるエラー
        outcome = "500"
    if outcome == "500":
        status, tgt_status, tgt_t, sent = 500, "500", round(rng.uniform(0.4, 2.5), 3), rng.randint(250, 400)
    elif outcome == "502":  # ターゲットが接続を切った
        status, tgt_status, tgt_t, resp_t, sent = 502, "-", -1, -1, rng.randint(250, 300)
    elif outcome == "504":  # ターゲットが時間内に答えなかった（ALB のアイドルタイムアウト 60 秒）
        status, tgt_status, tgt_t, resp_t, sent = 504, "-", -1, -1, rng.randint(250, 300)
    if resp_t != -1:
        resp_t = round(rng.uniform(0.0, 0.001), 3)
    duration = 60.0 if outcome == "504" else max(0.0, req_t) + max(0.0, tgt_t) + max(0.0, resp_t)
    created = t - timedelta(seconds=duration)
    proto, typ = ("HTTP/2.0", "h2") if rng.random() < 0.8 else ("HTTP/1.1", "https")
    cipher, tls = ("TLS_AES_128_GCM_SHA256", "TLSv1.3") if rng.random() < 0.85 else ("ECDHE-RSA-AES128-GCM-SHA256", "TLSv1.2")
    node = rng.choice(NODES)
    fields = [
        typ,
        ts_alb(t),
        ELB,
        f"{client_ip}:{rng.randint(1024, 65535)}",
        f"{target_ip}:{port}",
        f"{req_t:.3f}",
        f"{tgt_t:.3f}" if tgt_t != -1 else "-1",
        f"{resp_t:.3f}" if resp_t != -1 else "-1",
        str(status),
        tgt_status,
        str(received),
        str(sent),
        f'"{method} https://{DOMAIN}:443{path} {proto}"',
        f'"{ua}"',
        cipher,
        tls,
        f"arn:aws:elasticloadbalancing:{REGION}:{ACCOUNT}:targetgroup/{tg_name}/{tg_id}",
        f'"Root=1-{int(created.timestamp()):08x}-{hexstr(rng, 24)}"',
        f'"{DOMAIN}"',
        f'"{CERT_ARN}"',
        str(priority),
        ts_alb(created),
        '"forward"',
        '"-"',
        '"-"',
        f'"{target_ip}:{port}"',
        f'"{tgt_status}"',
        '"-"',
        '"-"',
        conn,
        '"-"',
        '"-"',
        '"-"',
        node,
        "-",
        "-",
    ]
    return t, node, " ".join(fields)


def redirect_entry(rng, t, client):
    client_ip, ua, conn = client
    node = rng.choice(NODES)
    fields = [
        "http", ts_alb(t), ELB, f"{client_ip}:{rng.randint(1024, 65535)}", "-", "0.000", "0.000", "0.000", "301", "-",
        str(rng.randint(80, 200)), str(rng.randint(150, 220)), f'"GET http://{DOMAIN}:80/ HTTP/1.1"', f'"{ua}"', "-", "-", "-",
        f'"Root=1-{int(t.timestamp()):08x}-{hexstr(rng, 24)}"', '"-"', '"-"', "0", ts_alb(t), '"redirect"',
        f'"https://{DOMAIN}:443/"', '"-"', '"-"', '"-"', '"-"', '"-"', conn, '"-"', '"-"', '"-"', node, "-", "-",
    ]  # fmt: skip
    return t, node, " ".join(fields)


def write_alb(root: Path, rng: random.Random) -> int:
    files: dict[tuple[datetime, str], list[tuple[datetime, str]]] = defaultdict(list)
    for t, node, line in alb_lines(rng):
        end = t.replace(second=0, microsecond=0) + timedelta(minutes=5 - t.minute % 5)
        files[(end, node)].append((t, line))
    for (end, node), rows in sorted(files.items()):
        rows.sort()
        d = root / f"AWSLogs/{ACCOUNT}/elasticloadbalancing/{REGION}/{end:%Y/%m/%d}"
        d.mkdir(parents=True, exist_ok=True)
        name = f"{ACCOUNT}_elasticloadbalancing_{REGION}_app.{LB_NAME}.{LB_ID}_{end:%Y%m%dT%H%MZ}_{node}_{hexstr(rng, 8)}.log.gz"
        write_gzip(d / name, "".join(line + "\n" for _, line in rows))
    return sum(len(v) for v in files.values())


def write_gzip(path: Path, text: str) -> None:
    """gzip のヘッダーの時刻（mtime）を 0 に固定して書く。
    gzip.open は書いた時刻をヘッダーに入れるので、同じ --seed でもファイルが変わり、Git の差分と CDK のアセットの上げ直しが起きる。"""
    with path.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as f:
        f.write(text.encode("utf-8"))


# ---------------------------------------------------------------- CloudTrail


def assumed_role(role: str, session: str, role_id: str, rng, *, web_identity: str | None = None, console=False) -> dict:
    ident = {
        "type": "AssumedRole",
        "principalId": f"{role_id}:{session}",
        "arn": f"arn:aws:sts::{ACCOUNT}:assumed-role/{role}/{session}",
        "accountId": ACCOUNT,
        "accessKeyId": "ASIA" + "".join(random.Random(session).choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") for _ in range(16)),
        "sessionContext": {
            "sessionIssuer": {
                "type": "Role",
                "principalId": role_id,
                "arn": f"arn:aws:iam::{ACCOUNT}:role/{'aws-reserved/sso.amazonaws.com/ap-northeast-1/' if role.startswith('AWSReservedSSO') else ''}{role}",
                "accountId": ACCOUNT,
                "userName": role,
            },
            "attributes": {"creationDate": "", "mfaAuthenticated": "false"},
        },
    }
    if web_identity:
        ident["sessionContext"]["webIdFederationData"] = {
            "federatedProvider": f"arn:aws:iam::{ACCOUNT}:oidc-provider/{web_identity}",
            "attributes": {},
        }
    return ident


class Trail:
    def __init__(self, rng: random.Random):
        self.rng = rng
        self.records: list[tuple[datetime, str, dict]] = []  # (時刻, リージョン, レコード)
        self.deployer = lambda: assumed_role("shop-github-deploy", "GitHubActions", "AROA4EXAMPLEDEPLOY01", rng, web_identity="token.actions.githubusercontent.com")
        self.oncall = lambda: assumed_role("AWSReservedSSO_AdministratorAccess_7c2e5d1a9f0b3e46", "sre-oncall", "AROA4EXAMPLEADMIN001", rng)
        self.reader = lambda: assumed_role("AWSReservedSSO_ReadOnlyAccess_0a8b7c6d5e4f3a21", "dev-reader", "AROA4EXAMPLEREAD0001", rng)
        self.monitor = lambda: assumed_role("shop-monitoring", "grafana", "AROA4EXAMPLEMONITOR1", rng)
        self.ecs_slr = lambda: {
            **assumed_role("AWSServiceRoleForECS", "ecs-service-scheduler", "AROA4EXAMPLEECSSLR01", rng),
            "invokedBy": "ecs.amazonaws.com",
        }

    def add(self, t, source, name, identity, *, params=None, response=None, read_only=True, ip=None, ua=None,
            error=None, event_type="AwsApiCall", region=REGION, extra=None, console=False):  # fmt: skip
        identity = json.loads(json.dumps(identity))
        if "sessionContext" in identity:
            identity["sessionContext"]["attributes"]["creationDate"] = ts_ct(t - timedelta(minutes=self.rng.randint(1, 50)))
        invoked = identity.get("invokedBy")
        rec = {
            "eventVersion": "1.09" if error else "1.08",
            "userIdentity": identity,
            "eventTime": ts_ct(t),
            "eventSource": source,
            "eventName": name,
            "awsRegion": region,
            "sourceIPAddress": invoked or ip or RUNNER_IP,
            "userAgent": invoked or ua or CLI_UA,
        }
        if error:
            rec["errorCode"], rec["errorMessage"] = error
        rec["requestParameters"] = params
        rec["responseElements"] = response
        rec["requestID"] = str(uuid.UUID(int=self.rng.getrandbits(128), version=4))
        rec["eventID"] = str(uuid.UUID(int=self.rng.getrandbits(128), version=4))
        rec["readOnly"] = read_only
        rec["eventType"] = event_type
        rec["managementEvent"] = True
        rec["recipientAccountId"] = ACCOUNT
        if extra:
            rec.update(extra)
        rec["eventCategory"] = "Management"
        if console:
            rec["sessionCredentialFromConsole"] = "true"
        if not invoked and event_type == "AwsApiCall":
            rec["tlsDetails"] = {
                "tlsVersion": "TLSv1.3",
                "cipherSuite": "TLS_AES_128_GCM_SHA256",
                "clientProvidedHostHeader": f"{source.split('.')[0]}.{region}.amazonaws.com",
            }
        self.records.append((t, region, rec))

    # ---- 筋書きの出来事

    def deploy(self, t, service: str, revision: int, *, by_console=False):
        who = self.oncall() if by_console else self.deployer()
        ua = CONSOLE_UA if by_console else CLI_UA.replace("ecs.update-service", "ecs.register-task-definition")
        ip = OFFICE_IP if by_console else RUNNER_IP
        if not by_console:
            self.add(t - timedelta(seconds=26), "sts.amazonaws.com", "AssumeRoleWithWebIdentity",
                     {"type": "WebIdentityUser", "principalId": f"{ACCOUNT}:repo:example-org/shop:ref:refs/heads/main",
                      "userName": "repo:example-org/shop:ref:refs/heads/main", "identityProvider": f"arn:aws:iam::{ACCOUNT}:oidc-provider/token.actions.githubusercontent.com"},
                     params={"roleArn": f"arn:aws:iam::{ACCOUNT}:role/shop-github-deploy", "roleSessionName": "GitHubActions", "durationSeconds": 3600},
                     response={"assumedRoleUser": {"arn": f"arn:aws:sts::{ACCOUNT}:assumed-role/shop-github-deploy/GitHubActions"}},
                     ua="aws-sdk-nodejs/3.940.0 linux/v22.21.1 configure-aws-credentials-for-github-actions", event_type="AwsApiCall")  # fmt: skip
            self.add(t - timedelta(seconds=3), "ecs.amazonaws.com", "RegisterTaskDefinition", who,
                     params={"family": service, "containerDefinitions": [{"name": service, "image": f"{ACCOUNT}.dkr.ecr.{REGION}.amazonaws.com/shop/{service}:{hexstr(self.rng, 7)}", "essential": True}],
                             "networkMode": "awsvpc", "requiresCompatibilities": ["FARGATE"], "cpu": "512", "memory": "1024"},
                     response={"taskDefinition": {"taskDefinitionArn": f"arn:aws:ecs:{REGION}:{ACCOUNT}:task-definition/{service}:{revision}", "revision": revision, "status": "ACTIVE"}},
                     read_only=False, ua=ua)  # fmt: skip
        self.add(t, "ecs.amazonaws.com", "UpdateService", who,
                 params={"cluster": "shop", "service": service, "taskDefinition": f"{service}:{revision}", "forceNewDeployment": False},
                 response={"service": {"serviceArn": f"arn:aws:ecs:{REGION}:{ACCOUNT}:service/shop/{service}", "serviceName": service,
                                       "taskDefinition": f"arn:aws:ecs:{REGION}:{ACCOUNT}:task-definition/{service}:{revision}", "desiredCount": 2}},
                 read_only=False, ip=ip, ua=ua if not by_console else CONSOLE_UA, console=by_console)  # fmt: skip

    def swap_targets(self, t, group: str, new: list[str], old: list[str]):
        tg_name, tg_id, port, _ = TARGET_GROUPS[group]
        arn = f"arn:aws:elasticloadbalancing:{REGION}:{ACCOUNT}:targetgroup/{tg_name}/{tg_id}"
        for i, ip in enumerate(new):
            self.add(t + timedelta(seconds=20 * i), "elasticloadbalancing.amazonaws.com", "RegisterTargets", self.ecs_slr(),
                     params={"targetGroupArn": arn, "targets": [{"id": ip, "port": port}]}, read_only=False)  # fmt: skip
        for i, ip in enumerate(old):
            self.add(t + timedelta(seconds=120 + 15 * i), "elasticloadbalancing.amazonaws.com", "DeregisterTargets", self.ecs_slr(),
                     params={"targetGroupArn": arn, "targets": [{"id": ip, "port": port}]}, read_only=False)  # fmt: skip

    def background(self):
        rng = self.rng
        t = START
        while t < END:  # 監視の読み取りは 1 分ごと、ECS のサービスの確認は 5 分ごと
            self.add(t + timedelta(seconds=rng.randint(0, 50)), "monitoring.amazonaws.com", "GetMetricData", self.monitor(),
                     params={"startTime": ts_ct(t - timedelta(minutes=5)), "endTime": ts_ct(t)}, ip="203.0.113.250",
                     ua="Grafana/12.3.0 aws-sdk-go-v2/1.39.6")  # fmt: skip
            if t.minute % 5 == 0:
                self.add(t + timedelta(seconds=rng.randint(0, 50)), "ecs.amazonaws.com", "DescribeServices", self.ecs_slr(),
                         params={"cluster": "shop", "services": ["web", "api", "checkout"]})  # fmt: skip
            if t.minute % 15 == 0:
                for role in ("web", "api", "checkout"):  # タスクのロールの資格情報の取り直し（AWS のサービスによる呼び出し）
                    self.add(t + timedelta(seconds=rng.randint(0, 50)), "sts.amazonaws.com", "AssumeRole",
                             {"type": "AWSService", "invokedBy": "ecs-tasks.amazonaws.com"},
                             params={"roleArn": f"arn:aws:iam::{ACCOUNT}:role/shop-{role}-task", "roleSessionName": hexstr(rng, 32)},
                             event_type="AwsApiCall")  # fmt: skip
            t += timedelta(minutes=1)
        # 当番の人がサインインして、ときどき画面を見る
        self.add(START + timedelta(minutes=42), "signin.amazonaws.com", "ConsoleLogin", self.oncall(),
                 response={"ConsoleLogin": "Success"}, read_only=False, ip=OFFICE_IP, ua=CONSOLE_UA, event_type="AwsConsoleSignIn",
                 region="us-east-1", extra={"additionalEventData": {"MobileVersion": "No", "MFAUsed": "Yes"}})  # fmt: skip
        for minutes in [43, 44, 47, 95, 140, 200, 318, 319, 320, 322, 335, 337, 345, 400, 470]:
            name = rng.choice(["DescribeServices", "ListTasks", "DescribeTasks"])
            self.add(START + timedelta(minutes=minutes, seconds=rng.randint(0, 59)), "ecs.amazonaws.com", name, self.oncall(),
                     params={"cluster": "shop"}, ip=OFFICE_IP, ua=CONSOLE_UA, console=True)  # fmt: skip
        for minutes in [318, 321, 324]:
            self.add(START + timedelta(minutes=minutes, seconds=rng.randint(0, 59)), "logs.amazonaws.com", "FilterLogEvents", self.oncall(),
                     params={"logGroupName": "/ecs/shop/checkout"}, ip=OFFICE_IP, ua=CONSOLE_UA, console=True)  # fmt: skip
        # 読み取り専用のロールで消そうとして断られる（エラーにはつながらない）
        self.add(START + timedelta(hours=3, minutes=40, seconds=12), "logs.amazonaws.com", "DeleteLogGroup", self.reader(),
                 params={"logGroupName": "/ecs/shop/old-batch"}, read_only=False, ip="198.51.100.81", ua=CONSOLE_UA, console=True,
                 error=("AccessDenied", f"User: arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_ReadOnlyAccess_0a8b7c6d5e4f3a21/dev-reader "
                        f"is not authorized to perform: logs:DeleteLogGroup on resource: arn:aws:logs:{REGION}:{ACCOUNT}:log-group:/ecs/shop/old-batch:* "
                        "because no identity-based policy allows the logs:DeleteLogGroup action"))  # fmt: skip
        # エラーにつながらない設定の変更
        self.add(START + timedelta(hours=4, minutes=31, seconds=8), "monitoring.amazonaws.com", "PutMetricAlarm", self.oncall(),
                 params={"alarmName": "shop-alb-5xx", "metricName": "HTTPCode_Target_5XX_Count", "threshold": 50.0, "period": 300},
                 read_only=False, ip=OFFICE_IP, ua=CONSOLE_UA, console=True)  # fmt: skip

    def story(self):
        # 01:58 api のデプロイ（エラーにつながらない）
        self.deploy(START + timedelta(hours=1, minutes=55, seconds=41), "api", 57)
        self.swap_targets(START + timedelta(hours=1, minutes=57), "api", API_TARGETS[1][1], API_TARGETS[0][1])
        # 05:10 checkout のデプロイ → 5xx が増える
        self.deploy(DEPLOY, "checkout", 43)
        self.swap_targets(START + timedelta(hours=5, minutes=11, seconds=40), "checkout", CHECKOUT_TARGETS[1][1], CHECKOUT_TARGETS[0][1])
        # 05:41 当番の人がコンソールで checkout:42 に戻す
        self.deploy(ROLLBACK, "checkout", 42, by_console=True)
        self.swap_targets(START + timedelta(hours=5, minutes=42, seconds=30), "checkout", CHECKOUT_TARGETS[2][1], CHECKOUT_TARGETS[1][1])
        # 07:10 web のデプロイ（エラーにつながらない）
        self.deploy(START + timedelta(hours=7, minutes=10, seconds=2), "web", 88)
        self.swap_targets(START + timedelta(hours=7, minutes=12), "web", WEB_TARGETS[1][1], WEB_TARGETS[0][1])

    def write(self, root: Path) -> int:
        files: dict[tuple[str, datetime], list[dict]] = defaultdict(list)
        for t, region, rec in self.records:
            # CloudTrail はおよそ 5 分ごとにまとめて届く。ファイル名の時刻は届いた時刻
            window_end = t.replace(second=0) + timedelta(minutes=5 - t.minute % 5)
            files[(region, window_end)].append(rec)
        for (region, window_end), recs in sorted(files.items()):
            delivered = window_end + timedelta(minutes=self.rng.randint(1, 4))
            self.rng.shuffle(recs)  # ファイルの中は時刻の順とは限らない
            d = root / f"AWSLogs/{ACCOUNT}/CloudTrail/{region}/{delivered:%Y/%m/%d}"
            d.mkdir(parents=True, exist_ok=True)
            unique = "".join(self.rng.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") for _ in range(16))
            name = f"{ACCOUNT}_CloudTrail_{region}_{delivered:%Y%m%dT%H%MZ}_{unique}.json.gz"
            write_gzip(d / name, json.dumps({"Records": recs}, separators=(",", ":")))
        return len(self.records)


# ---------------------------------------------------------------- 担当チームの表（手元の CSV）

OWNERS = [
    {"path_prefix": "/api/checkout", "target_group": "shop-checkout", "ecs_service": "checkout", "team": "決済チーム", "contact": "#team-payment"},
    {"path_prefix": "/api/", "target_group": "shop-api", "ecs_service": "api", "team": "EC バックエンドチーム", "contact": "#team-backend"},
    {"path_prefix": "/", "target_group": "shop-web", "ecs_service": "web", "team": "フロントエンドチーム", "contact": "#team-frontend"},
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default="sample-logs", help="出力先（既定: sample-logs）")
    parser.add_argument("--seed", type=int, default=20261219)
    args = parser.parse_args()
    root = Path(args.out)
    rng = random.Random(args.seed)
    n_alb = write_alb(root, rng)
    trail = Trail(rng)
    trail.background()
    trail.story()
    n_ct = trail.write(root)
    with (root / "service_owners.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(OWNERS[0]))
        w.writeheader()
        w.writerows(OWNERS)
    print(f"{root}/: ALB {n_alb} 行, CloudTrail {n_ct} 件, service_owners.csv {len(OWNERS)} 行")


if __name__ == "__main__":
    main()
