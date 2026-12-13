#!/usr/bin/env python3
"""Apply a SQL file to a Cloudflare D1 database, one statement at a time.

The D1 HTTP query endpoint takes a single statement, so this helper splits the
schema on semicolons (after stripping `--` comments) and applies each statement.
"already exists" / "duplicate column" responses are treated as idempotent
successes, which lets the same schema be re-applied safely.

Environment:
    CF_ACCOUNT_ID, CF_API_TOKEN, D1_DATABASE_ID

Usage:
    python3 scripts/d1_apply.py deploy/schema.sql
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "").strip()
TOKEN = os.environ.get("CF_API_TOKEN", "").strip()
DB_ID = os.environ.get("D1_DATABASE_ID", "").strip()

if not (ACCOUNT and TOKEN and DB_ID):
    sys.exit("CF_ACCOUNT_ID, CF_API_TOKEN and D1_DATABASE_ID are required")
if len(sys.argv) != 2:
    sys.exit("usage: d1_apply.py <schema.sql>")

URL = (f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}"
       f"/d1/database/{DB_ID}/query")

source = open(sys.argv[1], encoding="utf-8").read()
stripped = "\n".join(re.sub(r"--.*$", "", line) for line in source.splitlines())
statements = [s.strip() for s in stripped.split(";") if s.strip()]

if not statements:
    sys.exit("schema has no statements")

print(f"applying {len(statements)} statement(s) to D1 {DB_ID}")

for index, statement in enumerate(statements, 1):
    payload = json.dumps({"sql": statement}).encode("utf-8")
    req = urllib.request.Request(
        URL,
        data=payload,
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    result = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as response:
                result = json.load(response)
            break
        except urllib.error.HTTPError as exc:
            try:
                result = json.load(exc)
            except Exception:
                result = {"success": False, "errors": [{"message": str(exc)}]}
            break
        except Exception as exc:  # transient network error
            if attempt == 2:
                sys.exit(f"statement {index}: {exc}")
            time.sleep(1 + attempt)

    if result and result.get("success"):
        continue

    message = json.dumps(result)[:600] if result else "no response"
    lowered = message.lower()
    if "already exists" in lowered or "duplicate column" in lowered:
        print(f"  {index:02d}: already applied")
        continue

    print(f"  {index:02d}: FAILED\n{message}", file=sys.stderr)
    sys.exit(1)

print("schema applied")
