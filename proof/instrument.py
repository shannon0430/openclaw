# Fault injection for the proof run only: block delivery, refuse the retirement write, record events.
import sys

D = "extensions/codex/src/app-server/"
IMPORT = 'import { recordRetirementProof } from "./retirement-proof.js";\n'


def edit(name, pairs):
    text = open(D + name).read()
    for old, new, required in pairs:
        if text.count(old) != 1:
            if required:
                sys.exit(f"{name}: expected one match for {old!r}, found {text.count(old)}")
            continue
        text = text.replace(old, new)
    open(D + name, "w").write(text)


open(D + "retirement-proof.ts", "w").write(
    """import { appendFileSync } from "node:fs";

export function recordRetirementProof(event: string, turn: string) {
  const file = process.env.OPENCLAW_QA_RETIREMENT_LOG;
  if (file) {
    appendFileSync(file, `${JSON.stringify({ at: Date.now(), pid: process.pid, event, turn })}\\n`);
  }
}
"""
)

edit(
    "native-subagent-monitor-runtime.ts",
    [
        (
            'import type { NativeParentRegistration } from "./native-subagent-parent-owner.js";\n',
            'import type { NativeParentRegistration } from "./native-subagent-parent-owner.js";\n'
            + IMPORT,
            True,
        ),
        (
            "MonitorRuntime = {\n  deliverAgentHarnessCompletion,\n",
            "MonitorRuntime = {\n  deliverAgentHarnessCompletion: async (params) => {\n"
            '    recordRetirementProof("delivery blocked", params.childSessionKey);\n'
            '    return { delivered: false, path: "none", recoveryBlocked: true };\n  },\n',
            True,
        ),
    ],
)

edit(
    "native-subagent-assignment-store.ts",
    [
        (
            "import type { CodexNativeSubagentHistoryOwner }",
            IMPORT + "import type { CodexNativeSubagentHistoryOwner }",
            True,
        ),
        (
            '      const undelivered = reason && "status" in reason ? reason : undefined;\n',
            '      const undelivered = reason && "status" in reason ? reason : undefined;\n'
            "      if (undelivered) {\n"
            '        recordRetirementProof("retirement write refused", assignment.runId);\n'
            '        throw new Error("The proof fixture refused the retirement write.");\n'
            "      }\n"
            '      recordRetirementProof("assignment consumed", assignment.runId);\n',
            True,
        ),
    ],
)

edit(
    "native-subagent-completion-delivery.ts",
    [
        ("import type {\n  ChildState,", IMPORT + "import type {\n  ChildState,", True),
        (
            "    child.completionDelivery ??= registerAgentHarnessCompletion(registration);\n"
            "    if (\n      !state.owners.size",
            "    if (!child.completionDelivery) {\n"
            '      recordRetirementProof("completion registered", child.runId);\n    }\n'
            "    child.completionDelivery ??= registerAgentHarnessCompletion(registration);\n"
            "    if (\n      !state.owners.size",
            True,
        ),
        (
            '        if (outcome === "undelivered") {\n',
            '        if (outcome !== "undelivered") {\n'
            "          recordRetirementProof(`retire ${outcome}`, child.runId);\n        }\n"
            '        if (outcome === "undelivered") {\n',
            True,
        ),
        (
            "      retireExhausted: (assertCurrent: () => void) => {\n        assertCurrent();\n",
            "      retireExhausted: (assertCurrent: () => void) => {\n        assertCurrent();\n"
            '        recordRetirementProof("retire exhausted", child.runId);\n',
            False,
        ),
    ],
)

# Fixture model catalog: offer the native spawn tool directly, as the published catalog does for v1.
path = "extensions/qa-lab/src/providers/shared/mock-model-config.ts"
text = open(path).read()
old = "    supports_search_tool: true,\n"
if text.count(old) != 1:
    sys.exit("mock model catalog changed")
open(path, "w").write(
    text.replace(old, '    supports_search_tool: false,\n    multi_agent_version: "v1",\n')
)
