#!/usr/bin/env bash
# Deploy Stem to every place that needs the change:
#   vps     stem-server container on the VPS
#   relay   global relay container
#   viewer  public share viewer (static files next to the relay)
#   mac     Mac dmg: build, quit Stem.app, install, start it again
#   ios     iOS app to TestFlight
#
# The script ships the committed HEAD of the git worktree it lives in, and
# builds everything in that worktree. It merges nothing: to deploy a stream,
# run it from that stream's worktree. It refuses to start when tracked files
# have uncommitted changes. It runs the type check and the unit tests, and
# then ships only the targets whose part of the tree changed since that
# target's last deploy. The VPS checkout is moved to exactly that commit, also
# when its current commit is not an ancestor.
#
# Hosts, paths and keys come from a local file that is not in git:
#   ${STEM_DEPLOY_ENV:-$HOME/.config/stem/deploy.env}
# See the CONFIG block below for the names.
#
# Usage:
#   scripts/deploy.sh                 # test and ship what changed in this worktree's HEAD
#   scripts/deploy.sh --dry-run       # show the plan, change nothing
#   scripts/deploy.sh --only mac,vps  # ship these targets, changed or not
#   scripts/deploy.sh --skip ios      # never ship these targets
#   scripts/deploy.sh --no-tests
#
# The script never asks a question. It ships the plan without a stop, and for
# the Mac it quits Stem.app (force quits it if necessary), installs the new
# build and starts it again.
set -euo pipefail
HELP_END=30
case " $* " in *" -h "*|*" --help "*) sed -n "2,${HELP_END}p" "$0"; exit 0 ;; esac

# ---------------------------------------------------------------- CONFIG
ENV_FILE="${STEM_DEPLOY_ENV:-$HOME/.config/stem/deploy.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi
: "${VPS_HOST:?set VPS_HOST in $ENV_FILE (for example user@host)}"
: "${VPS_DIR:=services/stem}"                  # relative to the VPS user's home
: "${RELAY_HOST:?set RELAY_HOST in $ENV_FILE}"
: "${RELAY_DIR:=/root/services/stem-relay}"
: "${RELAY_HEALTH_URL:=}"                      # optional, checked after a relay deploy
: "${MAC_APP:=/Applications/Stem.app}"
# ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH: optional, passed to ios/scripts/testflight.sh
# DEPLOY_WORKTREE and DEFAULT_SOURCE are no longer read.
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/stem-deploy"
LOG_DIR="${DEPLOY_LOG_DIR:-$STATE_DIR/logs/$(date +%Y%m%d-%H%M%S)}"

ALL_TARGETS=(vps relay viewer mac ios)

# Which paths make each target ship. Keep in step with the stem-deploy skill.
paths_for() {
  case "$1" in
    vps)    echo "src/server src/shared scripts/sys-version.mjs Dockerfile package.json package-lock.json docker-compose.yml deploy docs/assistant" ;;
    relay)  echo "relay" ;;
    viewer) echo "src/share src/shared/share.ts vite.share.config.ts" ;;
    # The Mac app runs a local server too, so src/server counts.
    mac)    echo "src/desktop src/renderer src/preload src/shared src/server src/browser-extension electron.vite.config.ts electron-builder.yml package.json package-lock.json native build docs/assistant" ;;
    ios)    echo "ios" ;;
  esac
}

# ---------------------------------------------------------------- ARGS
ONLY=""
SKIP=""
DRY=0
TESTS=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --source) echo "--source is gone: the script ships the HEAD of the worktree it runs from; run it from the worktree you want to deploy" >&2; exit 2 ;;
    --only) ONLY="$2"; shift 2 ;;
    --skip) SKIP="$2"; shift 2 ;;
    --dry-run|-n) DRY=1; shift ;;
    --no-tests) TESTS=0; shift ;;
    --yes|-y) shift ;;  # no effect: the script never asks
    -h|--help) sed -n "2,${HELP_END}p" "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

in_list() { [[ ",$2," == *",$1,"* ]]; }
for t in ${ONLY//,/ } ${SKIP//,/ }; do
  in_list "$t" "$(IFS=,; echo "${ALL_TARGETS[*]}")" || { echo "unknown target: $t" >&2; exit 2; }
done

# ---------------------------------------------------------------- HELPERS
D=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || { echo "$(dirname "$0") is not in a git worktree" >&2; exit 2; }
g() { git -C "$D" "$@"; }
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf '\n\033[31mSTOP: %s\033[0m\n' "$*" >&2; exit 1; }
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o VisualHostKey=no -o LogLevel=ERROR)
vps() { ssh "${SSH_OPTS[@]}" "$VPS_HOST" "$@"; }
relay() { ssh "${SSH_OPTS[@]}" "$RELAY_HOST" "$@"; }
state_get() { [[ -f "$STATE_DIR/$1" ]] && cat "$STATE_DIR/$1" || true; }
state_set() { mkdir -p "$STATE_DIR"; echo "$2" > "$STATE_DIR/$1"; }
short() { echo "${1:0:8}"; }
stop_unless_dry() { if [[ $DRY -eq 1 ]]; then note "WARNING (a real run stops here): $1"; else die "$1"; fi; }
has_commit() { g cat-file -e "$1^{commit}" 2>/dev/null; }

res() { printf -v "RESULT_$1" '%s' "$2"; }
resget() { local n="RESULT_$1"; echo "${!n:-?}"; }
base_set() { printf -v "BASE_$1" '%s' "$2"; }
base_get() { local n="BASE_$1"; echo "${!n}"; }
mkdir -p "$LOG_DIR"

# node_modules/.package-lock.json is npm's record of what is installed. It
# matches package-lock.json when every locked package is installed at the
# locked version (optional packages for other platforms may be missing).
modules_match_lock() {
  node -e '
    const fs = require("fs");
    const [lockPath, hiddenPath] = process.argv.slice(1);
    let lock, hidden;
    try {
      lock = JSON.parse(fs.readFileSync(lockPath, "utf8")).packages;
      hidden = JSON.parse(fs.readFileSync(hiddenPath, "utf8")).packages;
    } catch { process.exit(1); }
    for (const [k, v] of Object.entries(lock)) {
      if (!k) continue;
      const h = hidden[k];
      if (!h) { if (v.optional) continue; process.exit(1); }
      if (h.version !== v.version) process.exit(1);
    }
    for (const k of Object.keys(hidden)) if (!(k in lock)) process.exit(1);
  ' "$D/package-lock.json" "$D/node_modules/.package-lock.json"
}

# ---------------------------------------------------------------- 1. NOW
say "What runs now"
HEAD_SHA=$(g rev-parse HEAD)
BRANCH=$(g symbolic-ref -q --short HEAD || echo "detached HEAD")
note "worktree:        $D"
note "deploy commit:   $(short "$HEAD_SHA") ($BRANCH) $(g log -1 --format=%s HEAD)"
if [[ "$BRANCH" == *--* ]]; then
  note "NOTE: $BRANCH looks like a DevTool task branch; this ships the task's commit, not its stream"
fi
LOCAL_DIRTY=$(g status --porcelain --untracked-files=no)
if [[ -n "$LOCAL_DIRTY" ]]; then
  msg="$D has uncommitted changes to tracked files; what ships must be a commit:
$LOCAL_DIRTY"
  stop_unless_dry "$msg"
fi
V=$(vps "cd $VPS_DIR && git rev-parse HEAD") || die "cannot read the VPS checkout"
VPS_DIRTY=$(vps "cd $VPS_DIR && git status --porcelain --untracked-files=no")
[[ -z "$VPS_DIRTY" ]] || die "the VPS checkout has modified files (an earlier deploy stopped half way):
$VPS_DIRTY"
note "VPS:             $(short "$V")"
if has_commit "$V"; then
  g merge-base --is-ancestor "$V" "$HEAD_SHA" ||
    note "VPS commit is not an ancestor of the deploy commit; the VPS checkout will be moved to it anyway"
else
  note "VPS commit $(short "$V") is not in the local repo; vps ships, with a full bundle"
fi

# Each target ships the diff since its own last deploy. The VPS knows its
# commit; for the others the script keeps a state file. With no state file,
# the VPS commit counts as deployed. The script writes that base to the state
# file before it ships, so a target that fails stays in the plan of the next
# run. The base need not be an ancestor: "git diff base HEAD" is still the
# change the target gets.
base_set vps "$V"
for t in relay viewer mac ios; do
  b=$(state_get "$t")
  if [[ -n "$b" ]] && has_commit "$b"; then base_set "$t" "$b"; else base_set "$t" "$V"; fi
done

# ---------------------------------------------------------------- 2. PLAN
say "Plan"
PLAN=(_)  # placeholder: bash 3.2 with set -u fails on an empty array
for t in "${ALL_TARGETS[@]}"; do
  base=$(base_get "$t")
  if has_commit "$base"; then
    # shellcheck disable=SC2046
    changed=$(g diff --name-only "$base" "$HEAD_SHA" -- $(paths_for "$t") | wc -l | tr -d ' ')
    since="since $(short "$base")"
  else
    changed=1; since="(base $(short "$base") is not in the local repo)"
  fi
  if [[ -n "$SKIP" ]] && in_list "$t" "$SKIP"; then
    note "$t: skip (--skip)"; res "$t" "skipped (--skip)"
  elif [[ -n "$ONLY" ]]; then
    if in_list "$t" "$ONLY"; then PLAN+=("$t"); note "$t: SHIP (--only, $changed files changed $since)"
    else note "$t: skip (not in --only)"; res "$t" "skipped (not in --only)"; fi
  elif [[ $changed -gt 0 ]]; then
    PLAN+=("$t"); note "$t: SHIP ($changed files changed $since)"
  else
    note "$t: skip (no change $since)"; res "$t" "skipped (unchanged)"
  fi
done
PLAN=("${PLAN[@]:1}")
has() { [[ ${#PLAN[@]} -gt 0 && " ${PLAN[*]} " == *" $1 "* ]]; }

# ---------------------------------------------------------------- 3. NODE_MODULES
# A DevTool task worktree links its stream's node_modules: use it as is, but
# only when it was installed from the same lockfile. A real folder gets
# "npm ci" when it does not match package-lock.json.
NPM_CI=0
if [[ ${#PLAN[@]} -gt 0 || $DRY -eq 1 ]]; then
  say "node_modules"
  if [[ -L "$D/node_modules" ]]; then
    link=$(readlink "$D/node_modules")
    [[ "$link" == /* ]] || link="$D/$link"
    owner=$(dirname "$link")
    note "symlink to $link"
    if ! cmp -s "$D/package-lock.json" "$owner/package-lock.json"; then
      msg="$D/node_modules is a symlink into $owner, whose package-lock.json differs from this worktree's; install this worktree's own node_modules (rm the link, npm ci) or deploy from $owner"
      stop_unless_dry "$msg"
    else
      note "its worktree has the same package-lock.json; use it as is"
    fi
  elif [[ -d "$D/node_modules" ]] && modules_match_lock; then
    note "matches package-lock.json"
  else
    NPM_CI=1
    note "missing or does not match package-lock.json: npm ci$([[ $DRY -eq 1 ]] && echo " (in a real run)")"
  fi
fi

if [[ $DRY -eq 1 ]]; then echo; echo "Dry run: nothing changed."; exit 0; fi
for t in relay viewer mac ios; do
  [[ -n "$(state_get "$t")" ]] || state_set "$t" "$(base_get "$t")"
done
if [[ ${#PLAN[@]} -eq 0 ]]; then
  echo; echo "Nothing to ship from $(short "$HEAD_SHA")."; exit 0
fi

# ---------------------------------------------------------------- 4. CHECK
if [[ $NPM_CI -eq 1 ]]; then
  say "npm ci in $D"
  (cd "$D" && npm ci --no-audit --no-fund) >"$LOG_DIR/npm-ci.log" 2>&1 || die "npm ci failed, see $LOG_DIR/npm-ci.log"
fi

if [[ $TESTS -eq 1 ]]; then
  say "Type check and unit tests"
  (cd "$D" && npm run -s typecheck) >"$LOG_DIR/typecheck.log" 2>&1 || die "typecheck failed, see $LOG_DIR/typecheck.log"
  note "typecheck: clean"
  # A busy machine sometimes gives one or two timing failures; run once more.
  if ! (cd "$D" && npx vitest run tests/unit) >"$LOG_DIR/unit.log" 2>&1; then
    note "unit tests failed once; run them again"
    (cd "$D" && npx vitest run tests/unit) >"$LOG_DIR/unit.log" 2>&1 || die "unit tests failed two times, see $LOG_DIR/unit.log"
  fi
  note "unit tests: $(grep -Eo 'Tests +[0-9]+ passed' "$LOG_DIR/unit.log" | tail -1)"
fi

say "Ship ${PLAN[*]} from $(short "$HEAD_SHA")"

# ---------------------------------------------------------------- 5. LONG BUILDS
# The dmg and the TestFlight upload take minutes; start them now.
MAC_PID=""; IOS_PID=""
if has mac; then
  say "Start the Mac dmg build (log: $LOG_DIR/dmg.log)"
  # codesign --timestamp asks Apple's timestamp server for every file; when it
  # does not answer the whole build fails with "A timestamp was expected but
  # was not found". That is a network blip, so build again (up to 3 times).
  build_dmg() {
    local try
    for try in 1 2 3; do
      (cd "$D" && npm run dist:mac) >"$LOG_DIR/dmg.log" 2>&1 && return 0
      grep -qE 'timestamp was expected|timestamp service is not available|The timestamp service' "$LOG_DIR/dmg.log" || return 1
      cp "$LOG_DIR/dmg.log" "$LOG_DIR/dmg.try$try.log"
      sleep $((try * 30))
    done
    return 1
  }
  build_dmg & MAC_PID=$!
fi
if has ios; then
  say "Start the TestFlight upload (log: $LOG_DIR/testflight.log)"
  (cd "$D/ios" && ASC_KEY_ID="${ASC_KEY_ID:-}" ASC_ISSUER_ID="${ASC_ISSUER_ID:-}" ASC_KEY_PATH="${ASC_KEY_PATH:-}" \
    scripts/testflight.sh) >"$LOG_DIR/testflight.log" 2>&1 & IOS_PID=$!
fi

# ---------------------------------------------------------------- 6. VPS
deploy_vps() {
  say "VPS stem-server"
  local bundle="$LOG_DIR/deploy.bundle" got
  # The deploy commit is HEAD of this worktree; a bundle needs a ref, not a
  # bare SHA. Stop if someone committed here while the tests ran.
  [[ "$(g rev-parse HEAD)" == "$HEAD_SHA" ]] || { res vps "FAILED: worktree HEAD moved away from $(short "$HEAD_SHA") during the deploy"; return 1; }
  if vps "cd $VPS_DIR && git cat-file -e $HEAD_SHA^{commit}" 2>/dev/null; then
    note "the VPS already has $(short "$HEAD_SHA")"
  else
    # Send what the VPS lacks: everything not reachable from its commit, or
    # the whole history when that commit is unknown here.
    local range=(HEAD)
    has_commit "$V" && range=(HEAD "^$V")
    g bundle create "$bundle" "${range[@]}" >"$LOG_DIR/vps-bundle.log" 2>&1 ||
      { res vps "FAILED: git bundle, see $LOG_DIR/vps-bundle.log"; return 1; }
    scp -q "${SSH_OPTS[@]}" "$bundle" "$VPS_HOST:/tmp/stem-deploy.bundle" || { res vps "FAILED: scp of the bundle"; return 1; }
    vps "cd $VPS_DIR && git fetch -q /tmp/stem-deploy.bundle HEAD && rm -f /tmp/stem-deploy.bundle" >"$LOG_DIR/vps-fetch.log" 2>&1 ||
      { res vps "FAILED: git fetch of the bundle on the VPS, see $LOG_DIR/vps-fetch.log"; return 1; }
  fi
  # Move the checkout to the deploy commit whether or not it descends from the
  # current one. Keep the branch name if it is on one. checkout (not reset
  # --hard) refuses to overwrite untracked files.
  got=$(vps "cd $VPS_DIR && { b=\$(git symbolic-ref -q --short HEAD) && git checkout -q -B \"\$b\" $HEAD_SHA || { [ -z \"\$b\" ] && git checkout -q --detach $HEAD_SHA; }; } && git rev-parse HEAD" 2>"$LOG_DIR/vps-checkout.log") || got=""
  [[ "$got" == "$HEAD_SHA" ]] || { res vps "FAILED: VPS HEAD is $(short "$got"), see $LOG_DIR/vps-checkout.log"; return 1; }
  note "checkout moved to $(short "$got")"
  local sha12=${HEAD_SHA:0:12}
  vps "cd $VPS_DIR && STEM_GIT_SHA=$sha12 docker compose build stem" >"$LOG_DIR/vps-build.log" 2>&1 ||
    { res vps "FAILED: docker build, see $LOG_DIR/vps-build.log"; return 1; }
  vps "cd $VPS_DIR && docker compose up -d stem" >>"$LOG_DIR/vps-build.log" 2>&1 ||
    { res vps "FAILED: docker compose up, see $LOG_DIR/vps-build.log"; return 1; }
  local boot=""
  for _ in $(seq 1 18); do
    sleep 5
    boot=$(vps "cd $VPS_DIR && docker compose logs --since 3m stem 2>&1 | grep -E 'system persona.*build' | tail -1" || true)
    [[ "$boot" == *"$sha12"* ]] && break
  done
  local ps
  ps=$(vps "cd $VPS_DIR && docker compose ps stem --format '{{.Status}}'" || true)
  note "boot: ${boot:-<no boot line>}"
  note "container: $ps"
  if [[ "$boot" == *"$sha12"* && "$ps" == Up* && "$ps" != *Restarting* ]]; then
    res vps "shipped, build $sha12"
  else
    res vps "FAILED: no boot line for $sha12 or the container is not Up (check docker logs caddy for heap OOM)"
    return 1
  fi
}

# ---------------------------------------------------------------- 7. RELAY + VIEWER
deploy_relay() {
  say "Global relay"
  # The compose file has "build: ./src" (short form) or "context: ./src".
  relay "grep -Eq '(build|context): *(\./)?src/?\$' $RELAY_DIR/docker-compose.yml" ||
    { res relay "FAILED: relay compose build context is not ./src; update this script"; return 1; }
  g archive "$HEAD_SHA" relay | relay "cd $RELAY_DIR && rm -rf src.old && mv src src.old && mkdir src && tar -x --strip-components=1 -C src" ||
    { res relay "FAILED: copy of relay/ (old code is in $RELAY_DIR/src.old)"; return 1; }
  relay "cd $RELAY_DIR && docker compose build && docker compose up -d" >"$LOG_DIR/relay.log" 2>&1 ||
    { res relay "FAILED: relay build, see $LOG_DIR/relay.log"; return 1; }
  sleep 5
  relay "docker logs --since 1m stem-relay 2>&1 | tail -5" | sed 's/^/   | /'
  if [[ -n "$RELAY_HEALTH_URL" ]] && ! curl -fsS --max-time 10 "$RELAY_HEALTH_URL" >/dev/null; then
    res relay "FAILED: $RELAY_HEALTH_URL does not answer"; return 1
  fi
  res relay "shipped"
}

deploy_viewer() {
  say "Share viewer"
  (cd "$D" && npm run -s build:share) >"$LOG_DIR/viewer.log" 2>&1 ||
    { res viewer "FAILED: build:share, see $LOG_DIR/viewer.log"; return 1; }
  # Copy into the same directory (rsync --delete), so a bind mount of it
  # still sees the new files. Keep the old files in viewer.old.
  relay "cd $RELAY_DIR && rm -rf viewer.old && cp -a viewer viewer.old" || { res viewer "FAILED: backup of viewer/"; return 1; }
  rsync -a --delete -e "ssh ${SSH_OPTS[*]}" "$D/dist/share/" "$RELAY_HOST:$RELAY_DIR/viewer/" ||
    { res viewer "FAILED: rsync"; return 1; }
  res viewer "shipped"
}

# ---------------------------------------------------------------- 8. MAC
install_mac() {
  say "Mac: install the dmg"
  if ! wait "$MAC_PID"; then res mac "FAILED: dmg build, see $LOG_DIR/dmg.log"; return 1; fi
  local dmg main mnt
  dmg=$(/bin/ls -t "$D"/release/*.dmg | head -1)
  main="$MAC_APP/Contents/MacOS/Stem"
  note "dmg: $(basename "$dmg")"
  mnt=$(hdiutil attach -nobrowse -noautoopen "$dmg" 2>/dev/null | awk -F'\t' '/\/Volumes\//{print $NF}')
  [[ -n "$mnt" ]] || { res mac "FAILED: cannot mount $dmg"; return 1; }
  # Match the main process exactly: Chrome keeps Stem native-host helpers
  # alive, and the iOS Simulator's Stem app has the same name.
  # Send SIGTERM, not an AppleScript quit: AppleScript can open a macOS
  # automation permission dialog. Electron quits cleanly on SIGTERM. If Stem
  # does not stop in 60 s, kill it.
  pkill -TERM -fx "$main" 2>/dev/null || true
  for _ in $(seq 1 60); do pgrep -fxq "$main" || break; sleep 1; done
  if pgrep -fxq "$main"; then
    note "Stem.app did not quit in 60 s; kill it"
    pkill -KILL -fx "$main" 2>/dev/null || true
    for _ in $(seq 1 10); do pgrep -fxq "$main" || break; sleep 1; done
  fi
  if pgrep -fxq "$main"; then
    hdiutil detach -quiet "$mnt" || true
    res mac "NOT INSTALLED: Stem.app did not stop, also after SIGKILL. dmg: $dmg"
    return 1
  fi
  if ! { rm -rf "$MAC_APP" && ditto "$mnt/Stem.app" "$MAC_APP"; }; then
    hdiutil detach -quiet "$mnt" || true
    res mac "FAILED: copy to $MAC_APP"; return 1
  fi
  hdiutil detach -quiet "$mnt" || true
  open -a "$MAC_APP" </dev/null >/dev/null 2>&1
  sleep 5
  local ver
  ver=$(defaults read "$MAC_APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo '?')
  if pgrep -fxq "$main"; then res mac "shipped, Stem $ver installed and running"
  else res mac "installed Stem $ver, but it is not running"; return 1; fi
}

wait_ios() {
  say "TestFlight"
  if wait "$IOS_PID"; then
    grep -E 'EXPORT SUCCEEDED|Upload succeeded' "$LOG_DIR/testflight.log" | tail -2 | sed 's/^/   /'
    res ios "shipped"
  else
    grep -E 'error:' "$LOG_DIR/testflight.log" | tail -5 | sed 's/^/   /'
    res ios "FAILED: see $LOG_DIR/testflight.log"; return 1
  fi
}

# Run each target; one failure does not stop the others. A target records its
# commit only when it shipped.
FAIL=0
run() { local t=$1 fn=$2; if "$fn"; then state_set "$t" "$HEAD_SHA"; else FAIL=1; fi; }
has vps && run vps deploy_vps
has relay && run relay deploy_relay
has viewer && run viewer deploy_viewer
has mac && run mac install_mac
has ios && run ios wait_ios

# ---------------------------------------------------------------- 9. REPORT
say "Result: deploy commit $(short "$HEAD_SHA") from $D (VPS base $(short "$V"))"
for t in "${ALL_TARGETS[@]}"; do printf '   %-7s %s\n' "$t" "$(resget "$t")"; done
note "logs: $LOG_DIR"
exit $FAIL
