"""Run the Python reference signer (docs/astro_sign_example.py) against a Jarvis MCP server.

python test/sigpytest.py --key k.pem --token-file t.txt [--url https://jarvis.marktsai.uk/mcp] [--send-to http://127.0.0.1:PORT/mcp]
Prints one JSON line per case: {"case": ..., "status": ..., "expect": ..., "ok": bool}
"""
import argparse, json, os, sys, time, urllib.request, urllib.error
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs"))
from astro_sign_example import load_key, signed_headers, call_mcp

ap = argparse.ArgumentParser()
ap.add_argument("--key", required=True); ap.add_argument("--token-file", required=True)
ap.add_argument("--key-id", default="test-key"); ap.add_argument("--url", default="https://jarvis.marktsai.uk/mcp")
ap.add_argument("--send-to", default=None)
a = ap.parse_args()
token = open(a.token_file, encoding="utf-8").read().strip()
key = load_key(a.key)
dest = a.send_to or a.url

def raw_post(body, headers):
    h = {"Content-Type": "application/json", "Accept": "application/json", **headers}
    req = urllib.request.Request(dest, data=body, headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, r.read()
    except urllib.error.HTTPError as e: return e.code, e.read()

def msg(i, method="tools/call"):
    m = {"jsonrpc": "2.0", "id": i, "method": method}
    if method == "tools/call": m["params"] = {"name": "jarvis_health", "arguments": {}}
    return json.dumps(m, separators=(",", ":")).encode()

def report(case, status, expect, extra=None):
    print(json.dumps({"case": case, "status": status, "expect": expect, "ok": status == expect, **({"detail": extra} if extra else {})}, ensure_ascii=False)); sys.stdout.flush()

# 1. unsigned (phase 1: allowed and logged)
s, _ = raw_post(msg(1), {"Authorization": "Bearer " + token}); report("unsigned", s, 200)
# 2. correctly signed, through the reference helper
s, out = call_mcp(a.url, token, key, a.key_id, json.loads(msg(2)), send_to=a.send_to)
report("signed", s, 200, (out or {}).get("result", {}).get("structuredContent", {}).get("ok") if isinstance(out, dict) else None)
# 3. tampered body: signed for one body, another body sent
b1, b2 = msg(3), msg(4, "ping")
s, body = raw_post(b2, signed_headers("POST", a.url, b1, token, key, a.key_id)); report("tampered", s, 401, body.decode()[:160])
# 4. replay: the same signed request twice
b = msg(5); h = signed_headers("POST", a.url, b, token, key, a.key_id)
s1, _ = raw_post(b, h); s2, body = raw_post(b, h)
report("replay-first", s1, 200); report("replay-second", s2, 401, body.decode()[:160])
# 5. expired: created 400 s ago
b = msg(6); s, body = raw_post(b, signed_headers("POST", a.url, b, token, key, a.key_id, created=int(time.time()) - 400)); report("expired", s, 401, body.decode()[:160])
