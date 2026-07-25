#!/usr/bin/env bash
set -euo pipefail

required_node_major=20
current_node_major="$(node -p 'process.versions.node.split(".")[0]')"

if (( current_node_major < required_node_major )); then
  echo "Node.js ${required_node_major}+ is required; current version is $(node --version)." >&2
  echo "Run 'nvm use' (the repository includes .nvmrc) and retry." >&2
  exit 1
fi

echo "=== Harness Initialization ==="

if [[ ! -d node_modules ]]; then
  echo "=== npm install ==="
  npm install
fi

echo "=== npm run check ==="
npm run check

echo "=== npm test ==="
npm test

echo "=== npm run demo ==="
npm run demo

echo "=== Verification Complete ==="
echo ""
echo "Next steps:"
echo "1. Read feature_list.json to see current feature state"
echo "2. Pick ONE unfinished feature to work on"
echo "3. Implement only that feature"
echo "4. Re-run verification before claiming done"
