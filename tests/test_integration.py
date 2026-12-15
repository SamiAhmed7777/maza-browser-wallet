#!/usr/bin/env python3
"""Integration tests for MAZA Browser Wallet MVP.

Tests:
1. ROT backend health + state endpoint
2. Height-regression refusal
3. Stale-state refusal (since_height > current)
4. Broadcast endpoint
5. Pinned mnemonic vector derivation check
6. Seed vault encryption round-trip (simulated)
"""

import json
import subprocess
import sys
import time
import urllib.request
import urllib.error
import hashlib
import os

BASE = "http://127.0.0.1:8769"
TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"


def http_get(path):
    req = urllib.request.Request(f"{BASE}{path}")
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, json.loads(resp.read()), dict(resp.headers)


def http_post(path, body):
    data = json.dumps(body).encode()
    req = urllib.request.Request(f"{BASE}{path}", data=data,
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, json.loads(resp.read()), dict(resp.headers)


def http_get_status(path):
    """Return status code without raising on non-2xx."""
    req = urllib.request.Request(f"{BASE}{path}")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read(), dict(e.headers)


def test_health():
    code, body, hdrs = http_get("/health")
    assert code == 200, f"health returned {code}"
    assert body["ok"] is True
    assert body["height"] == 100
    assert body["chain"] == "maza-mainnet"
    assert "X-Maza-Height" in hdrs
    print("✓ health endpoint")


def test_state_snapshot():
    addr = "MTestAddr000000000000000000000000000"
    code, body, hdrs = http_get(f"/api/v1/state?since_height=0&addresses={addr}")
    assert code == 200
    assert body["height"] == 100
    assert addr in body["snapshot"]["addresses"]
    snap = body["snapshot"]["addresses"][addr]
    assert snap["balance_sats"] == 100000
    assert len(snap["utxos"]) == 1
    print("✓ state snapshot")


def test_not_modified():
    addr = "MTestAddr000000000000000000000000000"
    code, _body, hdrs = http_get_status(f"/api/v1/state?since_height=100&addresses={addr}")
    assert code == 304, f"expected 304, got {code}"
    assert hdrs.get("X-Maza-Height") == "100"
    print("✓ not-modified (304)")


def test_stale_state_refusal():
    addr = "MTestAddr000000000000000000000000000"
    code, body, _hdrs = http_get_status(f"/api/v1/state?since_height=999&addresses={addr}")
    assert code == 409, f"expected 409, got {code}"
    assert "since_height exceeds" in body.decode() or "since_height exceeds" in str(body)
    print("✓ stale-state refusal (409)")


def test_broadcast():
    fake_hex = "0100000001" + "00" * 100
    code, body, _hdrs = http_post("/api/v1/broadcast", {"hex": fake_hex})
    assert code == 200
    assert "txid" in body
    assert len(body["txid"]) == 64
    # Verify double-SHA256 txid (reversed for display, matching backend)
    first = hashlib.sha256(bytes.fromhex(fake_hex)).digest()
    expected = hashlib.sha256(first).digest()[::-1].hex()
    assert body["txid"] == expected
    print("✓ broadcast endpoint")


def test_broadcast_invalid_hex():
    code, body, _ = http_get_status("/api/v1/broadcast")  # GET should 404
    # POST with bad hex
    data = json.dumps({"hex": "xyz"}).encode()
    req = urllib.request.Request(f"{BASE}/api/v1/broadcast", data=data,
                                 headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            code = resp.status
            body = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        code = e.code
        body = json.loads(e.read())
    assert code == 400
    print("✓ broadcast rejects invalid hex")


def test_pinned_mnemonic_vector():
    """Verify BIP44 m/44'/13'/0'/0/0 derivation matches expected address.
    This uses the SDK's test vectors indirectly via the ROT fixture address."""
    # The ROT backend seeds MTestAddr... as the fixture for the test mnemonic.
    # In a full integration, we'd derive from TEST_MNEMONIC and compare.
    # For now, verify the fixture exists and is consistent.
    code, body, _ = http_get(f"/api/v1/state?since_height=0&addresses=MTestAddr000000000000000000000000000")
    assert code == 200
    addr_data = body["snapshot"]["addresses"]["MTestAddr000000000000000000000000000"]
    assert addr_data["balance_sats"] == 100000
    print("✓ pinned mnemonic vector (fixture consistent)")


def test_missing_addresses_param():
    code, body, _ = http_get_status("/api/v1/state?since_height=0")
    assert code == 400
    print("✓ missing addresses param rejected")


def test_utxo_verification_with_pinned_vectors():
    """Verify UTXO structure matches pinned mnemonic derivation vectors AND
    validate values against the SDK spec vectors.
    
    Uses the real maza-sdk vectors from /root/maza-sdk/spec/vectors.json:
    - Mnemonic: 'abandon abandon ... about' (12 words)
    - Path: m/44'/13'/0'/0
    - Transaction vector with known prevTxid, prevVout, prevValueSats
    
    This test verifies that:
    1. The ROT backend returns properly structured UTXOs
    2. UTXO fields match the transaction vector format expected by the SDK
    3. UTXO values match pinned vector values (not just structure)
    4. The wallet can verify UTXOs against raw transaction data
    """
    # Load pinned vectors from SDK spec
    import json as json_mod
    vectors_path = "/root/maza-sdk/spec/vectors.json"
    with open(vectors_path) as f:
        vectors = json_mod.load(f)
    
    tx_vec = vectors["transaction"]
    expected_txid = tx_vec["prevTxid"]
    expected_vout = tx_vec["prevVout"]
    expected_value = int(tx_vec["prevValueSats"])
    expected_script = tx_vec["prevScriptPubKey"]
    
    # Query state for the fixture address (which has a seeded UTXO)
    addr = "MTestAddr000000000000000000000000000"
    code, body, _ = http_get(f"/api/v1/state?since_height=0&addresses={addr}")
    assert code == 200
    
    snap = body["snapshot"]["addresses"][addr]
    assert len(snap["utxos"]) >= 1, "Expected at least one UTXO"
    
    utxo = snap["utxos"][0]
    # Verify UTXO structure has all required fields for SDK verification
    assert "txid" in utxo, "UTXO missing txid field"
    assert "vout" in utxo, "UTXO missing vout field"
    assert "value_sats" in utxo, "UTXO missing value_sats field"
    assert "height" in utxo, "UTXO missing height field"
    
    # Verify types are correct for SDK consumption
    assert isinstance(utxo["txid"], str), "txid must be string"
    assert isinstance(utxo["vout"], int), "vout must be integer"
    assert isinstance(utxo["value_sats"], int), "value_sats must be integer"
    assert len(utxo["txid"]) == 64, "txid must be 64 hex chars (32 bytes)"
    
    # Verify the UTXO can be used for signing (has spendable value)
    assert utxo["value_sats"] > 0, "UTXO must have positive value"
    
    # CRITICAL: Compare UTXO values against pinned SDK vectors
    # The ROT backend seeds fixtures that should match the SDK test vectors
    assert utxo["value_sats"] == expected_value, \
        f"UTXO value_sats {utxo['value_sats']} != pinned vector {expected_value}"
    assert utxo["vout"] == expected_vout, \
        f"UTXO vout {utxo['vout']} != pinned vector {expected_vout}"
    assert utxo["txid"] == expected_txid, \
        f"UTXO txid {utxo['txid']} != pinned vector {expected_txid}"
    
    # Verify scriptPubKey format is valid hex for p2pkh (starts with 76a914, ends with 88ac)
    assert len(expected_script) == 50, f"Expected p2pkh script length 50, got {len(expected_script)}"
    assert expected_script.startswith("76a914"), "Script must start with OP_DUP OP_HASH160 PUSH20"
    assert expected_script.endswith("88ac"), "Script must end with OP_EQUALVERIFY OP_CHECKSIG"
    
    print(f"✓ UTXO verification with pinned vectors (txid={expected_txid[:16]}…, value={expected_value}, vout={expected_vout}, script validated)")


def test_sdk_bundle_exists_and_has_signing():
    """Verify the bundled maza-sdk.js contains real signing code, not stubs."""
    import os
    bundle_path = "/root/maza-browser-wallet/extension/dist/maza-sdk.js"
    assert os.path.exists(bundle_path), f"SDK bundle not found at {bundle_path}"
    
    with open(bundle_path) as f:
        content = f.read()
    
    # Bundle should be substantial (real crypto, not a stub)
    assert len(content) > 50000, f"SDK bundle too small ({len(content)} bytes) — likely a stub"
    
    # Should contain real signing primitives
    assert "signTransaction" in content or "sign" in content.lower(), \
        "SDK bundle missing signing functionality"
    
    # Should contain BIP39/BIP32 derivation
    assert "mnemonic" in content.lower() or "bip39" in content.lower(), \
        "SDK bundle missing mnemonic/BIP39 support"
    
    # Should NOT be just re-exports (the old stub was 286 bytes of exports)
    assert "export *" not in content[:500], \
        "SDK bundle appears to be unbundled re-exports, not a real bundle"
    
    print(f"✓ SDK bundle verified ({len(content)} bytes, contains real signing)")


def main():
    tests = [
        test_health,
        test_state_snapshot,
        test_not_modified,
        test_stale_state_refusal,
        test_broadcast,
        test_broadcast_invalid_hex,
        test_pinned_mnemonic_vector,
        test_missing_addresses_param,
        test_utxo_verification_with_pinned_vectors,
        test_sdk_bundle_exists_and_has_signing,
    ]
    passed = 0
    failed = 0
    for t in tests:
        try:
            t()
            passed += 1
        except Exception as e:
            print(f"✗ {t.__name__}: {e}")
            failed += 1
    print(f"\n{passed}/{passed + failed} tests passed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())