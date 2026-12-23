#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$(command -v "${OPENCODE_CLI:-opencode2}")"
scratch="$(mktemp -d)"
server=''
cleanup() {
  if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

export HOME="$scratch"
export XDG_CONFIG_HOME="$scratch/config" XDG_DATA_HOME="$scratch/data"
export XDG_CACHE_HOME="$scratch/cache" XDG_STATE_HOME="$scratch/state"
export OPENCODE_SERVER_PASSWORD="smoke-${RANDOM}-${RANDOM}-${RANDOM}"
mkdir -p "$XDG_CONFIG_HOME/opencode"
unset VERIFY_GATE_OFF LOOP_BREAKER_OFF

jq -n --arg root "$root" '{
  plugins: [$root + "/plugins/verify-gate", $root + "/plugins/loop-breaker"],
  skills: [$root + "/skills"]
}' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"

cd "$scratch"
: >"$scratch/server.log"
"$cli" serve --hostname 127.0.0.1 --port 0 >"$scratch/server.log" 2>&1 &
server=$!
url='' plugins='' skills=''
request() {
  curl --noproxy '*' -fsS --max-time 2 --user "opencode:$OPENCODE_SERVER_PASSWORD" "$url/api/$1"
}
for (( attempt=0; attempt<50; attempt++ )); do
  if [[ -z "$url" ]]; then
    log="$(<"$scratch/server.log")"
    if [[ "$log" =~ http://127\.0\.0\.1:[0-9]+ ]]; then url="${BASH_REMATCH[0]}"; fi
  fi
  if [[ -n "$url" ]] &&
    plugins="$(request plugin 2>/dev/null)" &&
    jq -e '([.data[] | select(.state.status == "active") | .id] |
      index("verify-gate") != null and index("loop-breaker") != null)' <<<"$plugins" >/dev/null &&
    skills="$(request skill 2>/dev/null | jq -c --arg root "$root/skills/" '
      [.data[] | select(.path | startswith($root)) | {id, autoinvoke}]')" &&
    jq -e '
      ([.[] | select(.autoinvoke != false) | .id] | sort) ==
        ["receiving-code-review", "systematic-debugging", "verification-before-completion"] and
      ([.[] | select(.autoinvoke == false) | .id] | sort) ==
        ["deploy-server", "long-task", "review-diff", "superpowers-complex-workflow"]
    ' <<<"$skills" >/dev/null; then
    printf '%s\n' 'OK: OpenCode activated both plugins and exposes only three skills automatically'
    exit 0
  fi
  if ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep 0.2
done
printf 'OpenCode activation or skill scope did not match:\nplugins=%s\nskills=%s\n' "$plugins" "$skills" >&2
while IFS= read -r line; do
  if [[ "$line" != 'server password '* ]]; then printf '%s\n' "$line" >&2; fi
done <"$scratch/server.log"
exit 1
