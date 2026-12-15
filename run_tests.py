#!/usr/bin/env python3
"""Starts ROT backend in a thread, runs integration tests, exits."""
import subprocess, sys, threading, time, os

os.chdir("/root/maza-browser-wallet")

# Start server in background thread via subprocess
proc = subprocess.Popen(
    [sys.executable, "rot-backend/server.py", "8765"],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
)

# Wait for server to be ready
import urllib.request
for _ in range(20):
    try:
        urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=1)
        break
    except Exception:
        time.sleep(0.25)
else:
    print("ERROR: ROT backend did not start")
    proc.kill()
    sys.exit(1)

print("ROT backend started on :8765")

# Run tests
result = subprocess.run([sys.executable, "tests/test_integration.py"])

proc.terminate()
proc.wait(timeout=5)

sys.exit(result.returncode)