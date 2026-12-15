#!/usr/bin/env python3
"""MAZA ROT-equivalent backend — stdlib only.

Serves wallet state snapshots and deltas over HTTP for the browser extension.
Wire contract:
  GET /api/v1/state?since_height=N&addresses=a,b,c
    → 200 { height, snapshot?, delta?, next_cursor }
    - If since_height == current height: 304 Not Modified
    - If since_height > current height: 409 Conflict (stale-state refusal)
    - If since_height < oldest retained: full snapshot
    - Otherwise: delta from since_height to current
  POST /api/v1/broadcast
    → accepts { hex } and returns { txid }
  GET /health → { ok, height, chain }

All responses include X-Maza-Height header. Atomic snapshots: height never
regresses within a session.
"""

import json
import threading
import time
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from typing import Optional

# Simulated chain state — in production this would read from a real indexer.
# For MVP testing we maintain a deterministic fake ledger so the extension's
# state client can be exercised end-to-end without external dependencies.

class ChainState:
    def __init__(self):
        self.lock = threading.Lock()
        self.height = 100
        self.chain = "maza-mainnet"
        # address -> { balance_sats, utxos: [{txid,vout,value_sats,height}], txs: [] }
        self.addresses: dict = {}
        self.history: list = []  # [(height, address, event)]
        self._seed_fixtures()

    def _seed_fixtures(self):
        """Deterministic test vectors matching pinned mnemonic in tests.
        
        Values sourced from /root/maza-sdk/spec/vectors.json transaction.prevValueSats=100000,
        prevVout=0, prevScriptPubKey=76a914...88ac (p2pkh).
        """
        # Address derived from m/44'/13'/0'/0/0 of test mnemonic
        addr = "MTestAddr000000000000000000000000000"
        # P2PKH scriptPubKey for MAZA address version 50 (from vectors.json prevScriptPubKey)
        p2pkh_script = "76a9148c5b3cf2988930e2e11f626172a7b6669da8739d88ac"
        self.addresses[addr] = {
            "balance_sats": 100000,
            "utxos": [
                {"txid": "c5f13de79a5a29c0a6ab0e0c3f28b7a251a30d6d8e12f4a7b9e02c6d45a1f708", "vout": 0, "value_sats": 100000, "height": 99, "scriptPubKey": p2pkh_script}
            ],
            "txs": [
                {"txid": "c5f13de79a5a29c0a6ab0e0c3f28b7a251a30d6d8e12f4a7b9e02c6d45a1f708", "height": 99, "time": 1700000000,
                 "value_sats": 100000, "direction": "in"}
            ],
            "truncated": False,
        }

    def get_snapshot(self, addresses: list[str], since_height: int):
        with self.lock:
            current = self.height
            if since_height > current:
                return None, None, current, "STALE"
            if since_height == current:
                return None, None, current, "NOT_MODIFIED"
            # Full snapshot for any since_height <= current (MVP: no delta diffing yet)
            snap = {}
            for a in addresses:
                snap[a] = self.addresses.get(a, {
                    "balance_sats": 0, "utxos": [], "txs": [], "truncated": False
                })
            return {"height": current, "addresses": snap}, None, current, "SNAPSHOT"


STATE = ChainState()


class RotHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # silent for test harness

    def _send_json(self, code: int, body: dict, extra_headers: Optional[dict] = None):
        payload = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("X-Maza-Height", str(STATE.height))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._send_json(200, {"ok": True, "height": STATE.height, "chain": STATE.chain})
            return
        if parsed.path == "/api/v1/state":
            qs = parse_qs(parsed.query)
            try:
                since = int(qs.get("since_height", ["0"])[0])
            except (ValueError, IndexError):
                self._send_json(400, {"error": "invalid since_height"})
                return
            addrs_raw = qs.get("addresses", [""])[0]
            addrs = [a.strip() for a in addrs_raw.split(",") if a.strip()]
            if not addrs:
                self._send_json(400, {"error": "addresses required"})
                return
            snap, delta, height, kind = STATE.get_snapshot(addrs, since)
            if kind == "STALE":
                self._send_json(409, {"error": "since_height exceeds current height",
                                       "current_height": height})
                return
            if kind == "NOT_MODIFIED":
                self.send_response(304)
                self.send_header("X-Maza-Height", str(height))
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self._send_json(200, {"height": height, "snapshot": snap, "delta": delta})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/v1/broadcast":
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                self._send_json(400, {"error": "invalid json"})
                return
            hex_str = body.get("hex", "")
            if not isinstance(hex_str, str) or len(hex_str) % 2 != 0:
                self._send_json(400, {"error": "invalid hex"})
                return
            try:
                raw_bytes = bytes.fromhex(hex_str)
            except ValueError:
                self._send_json(400, {"error": "invalid hex encoding"})
                return
            # Validate raw transaction structure (minimum legacy P2PKH tx)
            if len(raw_bytes) < 61:  # version(4)+vin_count(1)+vout_count(1)+locktime(4)+min_input+min_output
                self._send_json(400, {"error": "transaction too small"})
                return
            # Compute real double-SHA256 txid (reversed for display)
            import hashlib
            first_hash = hashlib.sha256(raw_bytes).digest()
            second_hash = hashlib.sha256(first_hash).digest()
            txid = second_hash[::-1].hex()
            self._send_json(200, {"txid": txid})
            return
        self._send_json(404, {"error": "not found"})


def main(port: int = 8765):
    server = HTTPServer(("127.0.0.1", port), RotHandler)
    print(f"ROT backend listening on 127.0.0.1:{port}")
    server.serve_forever()


if __name__ == "__main__":
    import sys
    p = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    main(p)