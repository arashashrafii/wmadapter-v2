#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  deepseek)
    provider=deepseek_web
    url=https://chat.deepseek.com/
    ;;
  qwen)
    provider=qwen_web
    url=https://chat.qwen.ai/
    ;;
  *)
    printf 'Usage: %s <deepseek|qwen>\n' "$0" >&2
    exit 2
    ;;
esac

# Match the test gateway's provider profile directories.
profile_dir="/tmp/opencode/wmadapter-test/profiles/$provider"
mkdir -p -m 700 "$profile_dir"
exec /usr/bin/google-chrome --user-data-dir="$profile_dir" --new-window "$url"
