#!/usr/bin/env bash
set -e

ENV="test"
SKIP_BUILD=false
SKIP_TESTS=false
SKIP_VERSION_BUMP=false

# Parse arguments
while [[ $# -gt 0 ]]; do
  case "$1" in
    test|live)
      ENV="$1"
      shift
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=true
      shift
      ;;
    --skip-version-bump)
      SKIP_VERSION_BUMP=true
      shift
      ;;
    *)
      echo "Unknown argument: $1"
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$SCRIPT_DIR/.."

# Step 1: Server verification & build
if [ "$SKIP_BUILD" = false ]; then
  echo ">>> Step 1/2: Building & Verifying RoboApps Server..."
  BUILD_ARGS=()
  if [ "$SKIP_TESTS" = true ]; then
    BUILD_ARGS+=(--skip-tests)
  fi
  if [ "$SKIP_VERSION_BUMP" = true ]; then
    BUILD_ARGS+=(--skip-version-bump)
  fi
  "$SCRIPT_DIR/build.sh" "${BUILD_ARGS[@]}"
else
  echo ">>> Step 1/2: Skipping server build..."
fi

# Step 2: Cloudflare Worker deploy
echo -e "\n>>> Step 2/2: Deploying RoboApps Server Worker to Cloudflare ($ENV environment)..."
cd "$ROOT_DIR"
if [ "$SKIP_BUILD" = true ] && [ "$SKIP_VERSION_BUMP" = false ]; then
  node scripts/bump-version.mjs
fi
npx wrangler deploy --env "$ENV"
