#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
bin_dir="${WMADAPTER_BIN_DIR:-$HOME/.local/bin}"
install_dependencies=true
install_browser=false

for arg in "$@"; do
  case "$arg" in
    --with-browser) install_browser=true ;;
    --skip-install) install_dependencies=false ;;
    -h|--help)
      cat <<'HELP'
Usage: ./install.sh [--with-browser] [--skip-install]

Install dependencies, build WMAdapter V2, and link the CLI into ~/.local/bin.
Set WMADAPTER_BIN_DIR to choose a different directory.
--with-browser installs Playwright Chromium.
--skip-install builds using the existing node_modules directory.
Run the printed commands to start the gateway and set the dashboard password.
HELP
      exit 0
      ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  printf 'Install Node.js and npm before running this installer.\n' >&2
  exit 1
fi

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 20 && minor >= 19 || major === 22 && minor >= 12 || major > 22 ? 0 : 1)'; then
  printf 'Use Node.js 20.19+ on the 20.x line, or Node.js 22.12+.\n' >&2
  exit 1
fi

cd -- "$project_dir"
if [[ -z "$bin_dir" ]]; then
  printf 'WMADAPTER_BIN_DIR cannot be empty.\n' >&2
  exit 1
fi
launcher="$bin_dir/wmadapter-v2"
if [[ -e "$launcher" || -L "$launcher" ]]; then
  if [[ ! -L "$launcher" || "$(readlink -- "$launcher")" != "$project_dir/bin/wmadapter.mjs" ]]; then
    printf 'A different command already exists at %s. Choose another WMADAPTER_BIN_DIR.\n' "$launcher" >&2
    exit 1
  fi
fi

if "$install_dependencies"; then
  npm install --no-package-lock
fi
if "$install_browser"; then
  ./node_modules/.bin/playwright install chromium
fi
npm run build
if [[ ! -e config.yaml && ! -L config.yaml ]]; then
  (set -o noclobber; cat config.example.yaml > config.yaml)
fi
mkdir -p -- "$bin_dir"
if [[ ! -L "$launcher" ]]; then
  ln -s -- "$project_dir/bin/wmadapter.mjs" "$launcher"
fi

printf '\nInstalled %s\n' "$launcher"
printf 'If wmadapter-v2 is missing from PATH, run: export PATH=%q:"$PATH"\n' "$bin_dir"
cat <<'HELP'

Start the gateway in one terminal:
  wmadapter-v2 serve

In another terminal, check the service and set a dashboard password:
  wmadapter-v2 status
  read -rsp 'Dashboard password: ' password; printf '\n'
  printf '%s' "$password" | wmadapter-v2 setup
  unset password

Open http://127.0.0.1:11555 for the dashboard, or run wmadapter-v2 help.
To use the test environment, run wmadapter-v2 serve --test and point the CLI
at it with WMADAPTER_URL=http://127.0.0.1:11556.
HELP
