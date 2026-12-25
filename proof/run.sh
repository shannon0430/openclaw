# Usage: run.sh <candidate | commit to take the retry files from> <expect fixed: 0|1> <real|smoke> <remote url>
set -euo pipefail
L=src/agents/subagents/announce/subagent-announce-obligation-lifecycle.ts
if [ "$1" != candidate ]; then
  git fetch -q --depth=1 "$4" "$1"
  git checkout -q FETCH_HEAD -- "$L" src/plugin-sdk/agent-harness-completion.ts extensions/codex/src/app-server/native-subagent-completion-delivery.ts
fi
python3 "$PROOF/instrument.py"
cp "$PROOF/codex-native-retirement-proof.e2e.test.ts" "$PROOF/codex-native-retirement-proof.isolation.mjs" extensions/qa-lab/src/
if [ "$3" = smoke ]; then
  sed -i 's/\[5_000, 15_000, 30_000, 60_000, 120_000, 300_000\]/[500, 600, 700, 800, 900, 1_000]/' "$L"
  export PROOF_GIVE_UP_MS=30000 PROOF_OBSERVE_MS=10000
fi
echo "RETRY_OWNER used $(git hash-object "$L"), candidate has $(git rev-parse "HEAD:$L"), mode $3"
git status --short
pnpm build qaRuntime > build.log 2>&1 || { tail -60 build.log; exit 1; }
status=0
mkdir -p "$RUNNER_TEMP/proof-home" "$RUNNER_TEMP/proof-tmp"
env -i HOME="$RUNNER_TEMP/proof-home" TMPDIR="$RUNNER_TEMP/proof-tmp" PATH="$PATH" LANG=C.UTF-8 TZ=UTC CI=true \
  OPENCLAW_QA_RETIREMENT_PROOF=1 PROOF_EXPECT_FIXED="$2" OPENCLAW_E2E_VERBOSE=1 \
  ${PROOF_GIVE_UP_MS:+PROOF_GIVE_UP_MS="$PROOF_GIVE_UP_MS"} ${PROOF_OBSERVE_MS:+PROOF_OBSERVE_MS="$PROOF_OBSERVE_MS"} \
  node scripts/run-vitest.mjs run --config test/vitest/vitest.e2e.config.ts extensions/qa-lab/src/codex-native-retirement-proof.e2e.test.ts > out.log 2>&1 || status=$?
sed 's/\x1b\[[0-9;]*m//g' out.log | grep -E 'RETIREMENT_PROOF|Tests  |×|Error|expected|received' | cut -c1-5000 | head -60 || true
if [ "$status" != 0 ]; then
  sed 's/\x1b\[[0-9;]*m//g' out.log | tail -60 | cut -c1-600
  exit "$status"
fi
grep -q RETIREMENT_PROOF_SUMMARY out.log
