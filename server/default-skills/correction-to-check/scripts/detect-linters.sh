#!/usr/bin/env bash
# Detect which linters a project uses, by config file, so a correction can be
# turned into a rule in the checker the project already runs.
#
# Usage: detect-linters.sh [repo-root]
# Prints one JSON object:
#   {"root":"...","linters":[{"name":"eslint","config":"eslint.config.js"}],
#    "ciYaml":true,"fallback":null}
# `fallback` is "ci-script" when no linter was found: write a script check and
# add it as a step in .agent-hub/ci.yaml.
set -euo pipefail

root="${1:-.}"
if [[ ! -d "$root" ]]; then
  echo "detect-linters.sh: not a directory: $root" >&2
  exit 2
fi
cd "$root"

found=()
seen=" "

add() {
  local name="$1" config="$2"
  case "$seen" in *" $name "*) return ;; esac
  seen+="$name "
  found+=("{\"name\":\"$name\",\"config\":\"${config//\"/\\\"}\"}")
}

# Config files at the root and one level down (monorepo packages), skipping
# dependency and VCS directories.
mapfile -t files < <(
  find . -maxdepth 2 \
    \( -name node_modules -o -name .git -o -name vendor -o -name .venv -o -name venv -o -name target -o -name dist \) -prune -o \
    -type f -print 2>/dev/null | sed 's|^\./||' | LC_ALL=C sort
)

has_section() { grep -qE "$2" "$1" 2>/dev/null; }

for f in ${files[@]+"${files[@]}"}; do
  base="${f##*/}"
  case "$base" in
    eslint.config.js | eslint.config.mjs | eslint.config.cjs | eslint.config.ts | .eslintrc | .eslintrc.js | .eslintrc.cjs | .eslintrc.json | .eslintrc.yml | .eslintrc.yaml)
      add eslint "$f" ;;
    biome.json | biome.jsonc) add biome "$f" ;;
    ruff.toml | .ruff.toml) add ruff "$f" ;;
    .flake8) add flake8 "$f" ;;
    .pylintrc | pylintrc) add pylint "$f" ;;
    mypy.ini | .mypy.ini) add mypy "$f" ;;
    .golangci.yml | .golangci.yaml | .golangci.toml | .golangci.json) add golangci-lint "$f" ;;
    .rubocop.yml) add rubocop "$f" ;;
    clippy.toml | .clippy.toml) add clippy "$f" ;;
    .semgrep.yml | .semgrep.yaml | semgrep.yml | semgrep.yaml) add semgrep "$f" ;;
    .swiftlint.yml) add swiftlint "$f" ;;
    detekt.yml) add detekt "$f" ;;
    phpstan.neon | phpstan.neon.dist) add phpstan "$f" ;;
    pyproject.toml)
      has_section "$f" '^\[tool\.ruff' && add ruff "$f"
      has_section "$f" '^\[tool\.pylint' && add pylint "$f"
      has_section "$f" '^\[tool\.mypy' && add mypy "$f"
      ;;
    setup.cfg | tox.ini)
      has_section "$f" '^\[flake8\]' && add flake8 "$f"
      has_section "$f" '^\[mypy\]' && add mypy "$f"
      ;;
    package.json)
      has_section "$f" '"eslintConfig"' && add eslint "$f"
      ;;
    Cargo.toml)
      # Every Rust toolchain ships clippy; disallowed-* config goes in clippy.toml.
      add clippy "$f" ;;
  esac
done
[[ -d .semgrep ]] && add semgrep ".semgrep/"

ci=false
[[ -f .agent-hub/ci.yaml ]] && ci=true

fallback=null
[[ ${#found[@]} -eq 0 ]] && fallback='"ci-script"'

linters=$(IFS=,; echo "${found[*]:-}")
printf '{"root":"%s","linters":[%s],"ciYaml":%s,"fallback":%s}\n' \
  "$(pwd)" "$linters" "$ci" "$fallback"
