#!/usr/bin/env bash
set -euo pipefail

DEPLOY="$(cd "$(dirname "$0")/.." && pwd)/bin/dockge-deploy"
FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT
export FIXTURE
DOCKGE_SSH_KEY="$FIXTURE/ssh key"
DOCKGE_HEALTH_TIMEOUT=1
export DOCKGE_SSH_KEY DOCKGE_HEALTH_TIMEOUT
mkdir -p "$FIXTURE/bin" "$FIXTURE/app"
touch "$DOCKGE_SSH_KEY" "$FIXTURE/app/Dockerfile"
printf 'services:\n  web:\n    ports: ["8080:80"]\n' >"$FIXTURE/app/compose.yaml"

cat >"$FIXTURE/bin/ssh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
command="${@: -1}"
printf 'ssh %s\n' "$command" >>"$FIXTURE/events"
bash -c "${command//\/opt\/stacks/$FIXTURE/stacks}"
SH

cat >"$FIXTURE/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\n' "$*" >>"$FIXTURE/events"
case " $* " in
  ' ps --format '*)
    if [[ -n "${PUBLISHED_BY:-}" ]]; then printf '%s|0.0.0.0:8080->80/tcp\n' "$PUBLISHED_BY"; fi
    exit "${DOCKER_PS_EXIT:-0}" ;;
  *' config --format json '*)
    printf '{"name":"app","services":{"web":{"ports":[{"published":"%s","protocol":"tcp"}]}}}\n' "${PUBLISHED:-8080}" ;;
  *' build '*) exit "${BUILD_EXIT:-0}" ;;
  *' up '*) exit 0 ;;
  *' ps --format json '*) printf '[{"State":"running","Health":""}]\n' ;;
  *' logs '*) exit 0 ;;
  *) exit 99 ;;
esac
SH

cat >"$FIXTURE/bin/rsync" <<'SH'
#!/usr/bin/env bash
printf 'rsync %s\n' "$*" >>"$FIXTURE/events"
exit "${RSYNC_EXIT:-0}"
SH

cat >"$FIXTURE/bin/curl" <<'SH'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$FIXTURE/events"
printf '%s' "${HTTP_STATUS:-200}"
SH

chmod +x "$FIXTURE"/bin/*
export PATH="$FIXTURE/bin:$PATH"

reset() {
  rm -rf "$FIXTURE/stacks"
  mkdir "$FIXTURE/stacks"
  : >"$FIXTURE/events"
}

run() {
  local expected=$1 status=0
  shift
  output="$(bash "$DEPLOY" --project "$FIXTURE/app" --host example.test --user runner --port 8080 "$@" 2>&1)" || status=$?
  if [[ "$status" != "$expected" ]]; then
    printf 'expected exit %s, got %s\n%s\n' "$expected" "$status" "$output" >&2
    exit 1
  fi
}

absent() {
  if grep -Fq -- "$1" "$FIXTURE/events"; then
    printf 'unexpected action: %s\n' "$1" >&2
    exit 1
  fi
}

reset
mkdir "$FIXTURE/stacks/app"
touch "$FIXTURE/stacks/app/compose.yaml"
run 31
absent 'rsync '
[[ "${output##*$'\n'}" == 'DEPLOY_FAIL stage=3 code=31 hint=unowned-stack' ]]

run 0 --dry-run --adopt-existing
grep -q 'rsync .*--dry-run' "$FIXTURE/events"
[[ ! -e "$FIXTURE/stacks/app/.dockge-deploy-owner" ]]
RSYNC_EXIT=23 run 40 --dry-run --adopt-existing
run 0 --skip-health --adopt-existing
[[ -s "$FIXTURE/stacks/app/.dockge-deploy-owner" ]]
[[ "${output##*$'\n'}" == *'health=skipped' ]]
grep -q 'rsync .*--rsync-path=' "$FIXTURE/events"
grep -q 'rsync .*--exclude=.env' "$FIXTURE/events"
PUBLISHED_BY=app run 0 --skip-health
run 31 --project-id other-project --adopt-existing

reset
PUBLISHED=9999 run 50
[[ "${output##*$'\n'}" == 'DEPLOY_FAIL stage=5 code=50 hint=port-not-published' ]]
absent 'docker compose -f compose.yaml build'
absent ' up '
# The marker survives a partial deploy and the same project can retry.
run 0 --health-path /ready
grep -Fq 'http://example.test:8080/ready' "$FIXTURE/events"
[[ "${output##*$'\n'}" == 'DEPLOY_OK '* && "${output##*$'\n'}" == *'health=verified' ]]

reset
DOCKER_PS_EXIT=1 run 30
absent 'rsync '
PUBLISHED_BY=another-stack run 30
[[ "${output##*$'\n'}" == 'DEPLOY_FAIL stage=3 code=30 hint=port-busy' ]]
absent 'rsync '

reset
BUILD_EXIT=1 run 50
absent ' up '
[[ "$output" != *'DEPLOY_OK'* ]]

reset
HTTP_STATUS=503 run 60
[[ "${output##*$'\n'}" == 'DEPLOY_FAIL stage=6 code=60 hint=health-timeout' ]]

printf '%s\n' 'OK: deploy ownership, dry-run, Compose port, build and HTTP health'
