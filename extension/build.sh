#!/bin/bash
set -e
# Bundle maza-sdk + rot-client + popup + service-worker into dist/
DIST=extension/dist
mkdir -p "$DIST"

# 1. Bundle maza-sdk with all deps via esbuild (IIFE, browser target)
SDK_DIR=/root/maza-sdk/typescript
if [ -f "$SDK_DIR/dist/maza-sdk.bundle.js" ]; then
  cp "$SDK_DIR/dist/maza-sdk.bundle.js" "$DIST/maza-sdk.js"
elif command -v npx >/dev/null 2>&1 && [ -f "$SDK_DIR/src/index.ts" ]; then
  echo "Building maza-sdk bundle..."
  (cd "$SDK_DIR" && npx esbuild src/index.ts --bundle --format=iife --global-name=MazaSDK --platform=browser --outfile=dist/maza-sdk.bundle.js --minify 2>/dev/null)
  cp "$SDK_DIR/dist/maza-sdk.bundle.js" "$DIST/maza-sdk.js"
else
  echo "ERROR: maza-sdk bundle not found and cannot be built" >&2
  exit 1
fi

# 2. Strip TS types from rot-client for runtime
sed -E \
  -e 's/^export (class|function|const|let|var|interface|type) /\1 /' \
  -e '/^export \{.*\};?$/d' \
  -e 's/: [A-Za-z_][A-Za-z0-9_<>\[\]|, ]*//g' \
  -e 's/ as [A-Za-z_][A-Za-z0-9_]*//g' \
  -e '/^interface [^{]*\{/,/^\}/d' \
  -e '/^type [^=]*=/,/;$/d' \
  extension/src/state/rot-client.ts > "$DIST/rot-client.js"

# 3. Popup: prepend SDK + ROT client, strip TS
{
  cat "$DIST/maza-sdk.js"
  echo ""
  cat "$DIST/rot-client.js"
  echo ""
  sed -E \
    -e 's/^export (class|function|const|let|var) /\1 /' \
    -e '/^export \{.*\};?$/d' \
    -e 's/: [A-Za-z_][A-Za-z0-9_<>\[\]|, ]*//g' \
    -e 's/ as [A-Za-z_][A-Za-z0-9_]*//g' \
    -e '/^declare .*/d' \
    -e '/^interface [^{]*\{/,/^\}/d' \
    extension/src/popup/popup.ts
} > "$DIST/popup.js"

# 4. Service worker: strip TS
sed -E \
  -e 's/^export (class|function|const|let|var) /\1 /' \
  -e '/^export \{.*\};?$/d' \
  -e 's/: [A-Za-z_][A-Za-z0-9_<>\[\]|, ]*//g' \
  -e 's/ as [A-Za-z_][A-Za-z0-9_]*//g' \
  -e '/^interface [^{]*\{/,/^\}/d' \
  extension/src/service/service-worker.ts > "$DIST/service-worker.js"

echo "Build complete:"
ls -la "$DIST/"