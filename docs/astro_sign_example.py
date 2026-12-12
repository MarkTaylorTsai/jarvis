"""Reference implementation: sign requests to the Jarvis MCP server.

HTTP Message Signatures (RFC 9421) with Ed25519, plus Content-Digest (RFC 9530, sha-256).
Needs: pip install cryptography   (Python 3.8+, standard library otherwise)

Usage as a library:
    from astro_sign_example import load_key, signed_headers, call_mcp
    key = load_key("astro-2026-12.pem")
    result = call_mcp("https://jarvis.marktsai.uk/mcp", token, key, "astro-2026-12",
                      {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": {"name": "jarvis_health", "arguments": {}}})

Usage from the command line (prints the JSON-RPC response):
    python astro_sign_example.py --key astro-2026-12.pem --token-file token.txt
"""
import argparse
import base64
import hashlib
import json
import secrets
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import load_pem_private_key

MCP_URL = "https://jarvis.marktsai.uk/mcp"
KEY_ID = "astro-2026-12"


def load_key(path):
    with open(path, "rb") as f:
        key = load_pem_private_key(f.read(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("the key must be an Ed25519 private key")
    return key


def content_digest(body: bytes) -> str:
    """RFC 9530 Content-Digest with sha-256: sha-256=:<base64>:"""
    return "sha-256=:" + base64.b64encode(hashlib.sha256(body).digest()).decode("ascii") + ":"


def target_uri(url: str) -> str:
    """@target-uri: scheme://authority/path?query exactly as the request is sent (no fragment)."""
    u = urlsplit(url)
    return f"{u.scheme}://{u.netloc}{u.path or '/'}" + (f"?{u.query}" if u.query else "")


def signed_headers(method, url, body, bearer_token, private_key, key_id=KEY_ID,
                   created=None, nonce=None, label="sig1"):
    """Return the headers to add: Authorization, Content-Digest, Signature-Input, Signature.

    Covered components, in this order:
        "@method" "@target-uri" "content-digest" "authorization"
    """
    method = method.upper()
    created = int(time.time()) if created is None else int(created)
    nonce = nonce or secrets.token_urlsafe(24)          # fresh for every request
    authorization = f"Bearer {bearer_token}"
    digest = content_digest(body)
    params = ('("@method" "@target-uri" "content-digest" "authorization")'
              f';created={created};keyid="{key_id}";alg="ed25519";nonce="{nonce}"')
    signature_base = "\n".join([
        f'"@method": {method}',
        f'"@target-uri": {target_uri(url)}',
        f'"content-digest": {digest}',
        f'"authorization": {authorization}',
        f'"@signature-params": {params}',
    ])
    signature = base64.b64encode(private_key.sign(signature_base.encode("utf-8"))).decode("ascii")
    return {
        "Authorization": authorization,
        "Content-Digest": digest,
        "Signature-Input": f"{label}={params}",
        "Signature": f"{label}=:{signature}:",
    }


def call_mcp(url, bearer_token, private_key, key_id, message, send_to=None, timeout=70):
    """POST one JSON-RPC message, signed. Returns (status, parsed JSON or text).

    send_to: optional different address to actually connect to (testing only); the
    signature is always made for `url`, which must be the public MCP URL.
    """
    body = json.dumps(message, separators=(",", ":")).encode("utf-8")   # sign the exact bytes you send
    headers = signed_headers("POST", url, body, bearer_token, private_key, key_id)
    headers.update({"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    req = urllib.request.Request(send_to or url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            status, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
    try:
        return status, json.loads(raw or b"null")
    except ValueError:
        return status, raw.decode("utf-8", "replace")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Signed jarvis_health call to the Jarvis MCP server")
    ap.add_argument("--key", required=True, help="Ed25519 private key (PEM)")
    ap.add_argument("--token-file", required=True, help="file that contains the MCP bearer token")
    ap.add_argument("--key-id", default=KEY_ID)
    ap.add_argument("--url", default=MCP_URL)
    a = ap.parse_args()
    with open(a.token_file, encoding="utf-8") as f:
        token = f.read().strip()
    status, out = call_mcp(a.url, token, load_key(a.key), a.key_id,
                           {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": {"name": "jarvis_health", "arguments": {}}})
    print(status, json.dumps(out, ensure_ascii=False))
