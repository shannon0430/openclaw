// Temporary real-Gateway proof for openclaw/openclaw#200947. Not part of the proposed patch.
// Real Gateway, bundled Codex binary, loopback model. The fixture blocks delivery and refuses
// the retirement write; the retry owner under test is not modified.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { closeQaHttpServer, dispatchQaHttpRequest } from "./bus-server.js";
import { prepareRetirementProofIsolation } from "./codex-native-retirement-proof.isolation.mjs";
import { createQaGatewayChild } from "./gateway-child.js";
import {
  readBody,
  type QaMockProviderDispatchResult,
} from "./providers/mock-openai/mock-openai-contracts.js";
import { writeMockOpenAiResponsesHttp } from "./providers/mock-openai/mock-openai-responses-http.js";
import { attachQaMockResponsesWebSocketServer } from "./providers/mock-openai/mock-openai-responses-websocket.js";
import { MockResponseStream } from "./providers/mock-openai/mock-openai-stream.js";
import { writeJson } from "./providers/shared/http-json.js";
import {
  createMockProviderMap,
  listMockCodexModelInfos,
} from "./providers/shared/mock-model-config.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const UTILITY_MODEL_ID = "qa-retirement-utility";
const UTILITY_MODEL = `mock-openai/${UTILITY_MODEL_ID}`;
const PARENT = "RETIREMENT_PROOF_PARENT";
const CHILD = "RETIREMENT_PROOF_CHILD";
const SECOND = "RETIREMENT_PROOF_SECOND_TURN";
const SESSION_KEY = "agent:qa:retirement-proof";
const GIVE_UP_MS = Number(process.env.PROOF_GIVE_UP_MS ?? 660_000);
const OBSERVE_MS = Number(process.env.PROOF_OBSERVE_MS ?? 60_000);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Tool = {
  type?: string;
  name?: string;
  tools?: Tool[];
  parameters?: { properties?: Record<string, unknown> };
};
type ProofEvent = { at: number; pid: number; event: string; turn: string };

function flattenTools(value: unknown): Array<{ tool: Tool; namespace?: string }> {
  return ((Array.isArray(value) ? value : []) as Tool[]).flatMap((tool) =>
    tool.type === "namespace"
      ? (tool.tools ?? []).map((child) => ({ tool: child, namespace: tool.name }))
      : [{ tool }],
  );
}

function storedAssignments(stateDir: string) {
  const database = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = database
      .prepare(
        "SELECT value_json FROM plugin_state_entries WHERE plugin_id = 'codex' AND namespace = 'app-server-thread-bindings'",
      )
      .all() as Array<{ value_json: string }>;
    return rows.flatMap((row) => {
      const value = JSON.parse(row.value_json) as {
        nativeSubagentAssignments?: { assignments?: Array<{ runId: string }> };
      };
      return (value.nativeSubagentAssignments?.assignments ?? []).map(({ runId }) => runId);
    });
  } finally {
    database.close();
  }
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await sleep(200);
  }
  return undefined;
}

it.runIf(process.env.OPENCLAW_QA_RETIREMENT_PROOF === "1")(
  "ends refused retirement across parent registrations in one Gateway",
  { timeout: GIVE_UP_MS + OBSERVE_MS + 300_000 },
  async () => {
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) {
      expect(Object.hasOwn(process.env, key)).toBe(false);
    }
    const root = tempDirs.make("openclaw-retirement-proof-");
    const eventLog = path.join(root, "events.jsonl");
    await fs.writeFile(eventLog, "");
    const isolation = await prepareRetirementProofIsolation(
      root,
      Object.fromEntries(
        [
          "HOME",
          "USERPROFILE",
          "OPENCLAW_HOME",
          "OPENCLAW_STATE_DIR",
          "OPENCLAW_CONFIG_PATH",
        ].map((key) => [key, path.join(root, key.toLowerCase())]),
      ),
      process.execPath,
    );
    expect(isolation.verified).toBe(true);
    const isolatedEnv = Object.fromEntries(
      Object.entries(isolation.env as Record<string, string>).filter(([key]) =>
        /^(PATH|OPENCLAW_PATH_BOOTSTRAPPED|GH_|XDG_|GIT_|SSH_)/.test(key),
      ),
    );
    const events = async () =>
      (await fs.readFile(eventLog, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ProofEvent);
    // Real retry waits are longer than the runner's no-output limit.
    const heartbeat = setInterval(async () => {
      console.log(`RETIREMENT_PROOF_WAITING events=${(await events()).length}`);
    }, 60_000);
    const requests: string[] = [];
    let releaseChild: () => void = () => {};
    const childReleased = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    const dispatch = async ({
      body,
    }: {
      body: Record<string, unknown>;
    }): Promise<QaMockProviderDispatchResult> => {
      const model = typeof body.model === "string" ? body.model : "";
      const text = JSON.stringify(body.input ?? "");
      const previous =
        typeof body.previous_response_id === "string" ? body.previous_response_id : "";
      const role =
        model === UTILITY_MODEL_ID
          ? "utility"
          : text.includes(SECOND) || previous.startsWith("resp_second")
            ? "second"
            : text.includes(PARENT) || previous.startsWith("resp_parent")
              ? "parent"
              : text.includes(CHILD) || previous.startsWith("resp_child")
                ? "child"
                : "other";
      requests.push(role);
      const stream = new MockResponseStream(`resp_${role}_${randomUUID()}`);
      const id = randomUUID();
      const input = (Array.isArray(body.input) ? body.input : []) as Array<
        Record<string, unknown> & { type?: string }
      >;
      console.log(
        `RETIREMENT_PROOF_REQUEST ${JSON.stringify({ role, model, items: input.map(({ type }) => type) })}`,
      );
      if (role === "parent" && !input.some((item) => item.call_id === "call_spawn")) {
        const tools = [
          ...flattenTools(body.tools),
          ...input.flatMap((item) =>
            item.type === "additional_tools" ? flattenTools(item.tools) : [],
          ),
        ];
        const spawn = tools.find(({ tool }) => tool.name === "spawn_agent");
        if (!spawn) {
          const names = tools.map(({ tool, namespace }) => `${namespace ?? ""}/${tool.name ?? tool.type}`);
          console.log(`RETIREMENT_PROOF_NO_SPAWN ${JSON.stringify(names)}`);
          throw new Error("spawn_agent is unavailable");
        }
        const properties = spawn.tool.parameters?.properties ?? {};
        console.log(
          `RETIREMENT_PROOF_SPAWN ${JSON.stringify({ namespace: spawn.namespace, properties: Object.keys(properties) })}`,
        );
        stream.tool({
          type: "function_call",
          id: `fc_${id}`,
          call_id: "call_spawn",
          name: "spawn_agent",
          ...(spawn.namespace ? { namespace: spawn.namespace } : {}),
          arguments: JSON.stringify({
            message: `${CHILD} Reply with one short line.`,
            ...(Object.hasOwn(properties, "task_name") ? { task_name: "retirement_child" } : {}),
            ...(Object.hasOwn(properties, "fork_turns") ? { fork_turns: "none" } : {}),
            ...(Object.hasOwn(properties, "fork_context") ? { fork_context: false } : {}),
          }),
        });
      } else {
        if (role === "child") {
          await childReleased;
        }
        stream.message({ id: `msg_${id}`, text: `${role.toUpperCase()}_DONE` });
      }
      return { events: stream.complete(16), model };
    };
    const server = createServer((req, res) => {
      dispatchQaHttpRequest(res, async () => {
        if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
          writeJson(res, 200, {
            data: [{ id: "gpt-5.6-luna", object: "model" }],
            models: listMockCodexModelInfos(),
          });
        } else if (req.method === "POST" && req.url === "/v1/responses") {
          const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
          await writeMockOpenAiResponsesHttp(res, true, await dispatch({ body }));
        } else {
          res.writeHead(404).end();
        }
      });
    });
    const sockets = attachQaMockResponsesWebSocketServer({ server, dispatch });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("mock provider failed to bind");
    }
    const providerBaseUrl = `http://127.0.0.1:${address.port}/v1`;
    const requireCodex = createRequire(path.join(REPO_ROOT, "extensions/codex/package.json"));
    const owner = createQaGatewayChild();
    let logs = () => "";
    try {
      const utilityProvider = createMockProviderMap("mock-openai", providerBaseUrl, [
        UTILITY_MODEL,
      ])["mock-openai"];
      const gateway = await owner.start({
        repoRoot: REPO_ROOT,
        command: {
          executablePath: process.execPath,
          argsPrefix: [path.join(REPO_ROOT, "dist/index.js")],
          cwd: REPO_ROOT,
          usePackagedPlugins: true,
        },
        providerBaseUrl,
        transportBaseUrl: "",
        providerMode: "mock-openai",
        primaryModel: "mock-openai/gpt-5.6-luna",
        alternateModel: "mock-openai/gpt-5.6-luna-alt",
        forcedRuntime: "codex",
        runtimeSelection: "configured",
        controlUiEnabled: false,
        runtimeEnvPatch: { ...isolatedEnv, OPENCLAW_QA_RETIREMENT_LOG: eventLog },
        mutateConfig: (config) => {
          const models = (config.models ??= {});
          models.providers = { ...models.providers, "mock-openai": utilityProvider! };
          const defaults = ((config.agents ??= {}).defaults ??= {});
          defaults.utilityModel = UTILITY_MODEL;
          defaults.models = {
            ...defaults.models,
            [UTILITY_MODEL]: { agentRuntime: { id: "openclaw" } },
          };
          defaults.modelPolicy = {
            ...defaults.modelPolicy,
            allow: [...(defaults.modelPolicy?.allow ?? []), UTILITY_MODEL],
          };
          // An explicitly disconnected managed identity keeps the Gateway from
          // looking for native GitHub credentials.
          config.tools = {
            ...config.tools,
            github: { kind: "oauth", profileId: `ghp_${randomUUID().replaceAll("-", "")}` },
          };
          const plugins = (config.plugins ??= {});
          plugins.slots = { ...plugins.slots, memory: "none" };
          plugins.entries = {
            ...plugins.entries,
            codex: {
              enabled: true,
              config: {
                appServer: { command: requireCodex.resolve("@openai/codex/bin/codex.js") },
              },
            },
          };
          return config;
        },
      });
      logs = () => gateway.logs();
      const stateDir = gateway.runtimeEnv.OPENCLAW_STATE_DIR!;
      const turn = async (message: string) => {
        const started = (await gateway.call("chat.send", {
          sessionKey: SESSION_KEY,
          message,
          deliver: false,
          idempotencyKey: randomUUID(),
        })) as { runId: string };
        return (await gateway.call(
          "agent.wait",
          { runId: started.runId, timeoutMs: 90_000 },
          { timeoutMs: 95_000 },
        )) as { status: string };
      };
      const first = await turn(`${PARENT} Start one child.`);
      const assigned = await until(() => {
        const rows = storedAssignments(stateDir);
        return rows.length ? rows : undefined;
      }, 20_000);
      console.log(
        `RETIREMENT_PROOF_SETUP ${JSON.stringify({ first: first.status, assigned: assigned?.length ?? 0, requests })}`,
      );
      expect(first.status).toBe("ok");
      expect(assigned).toHaveLength(1);
      releaseChild();
      const isRelease = ({ event }: ProofEvent) =>
        event === "retire unavailable" || event === "retire exhausted";
      await until(async () => (await events()).find(isRelease), GIVE_UP_MS);
      const before = await events();
      const storedAfterGiveUp = storedAssignments(stateDir).length;
      const secondAt = Date.now();
      const second = await turn(`${SECOND} Continue.`);
      await sleep(OBSERVE_MS);
      const all = await events();
      const after = all.slice(before.length);
      const start = before.find(({ event }) => event === "retirement write refused")?.at ?? 0;
      const tally = (rows: ProofEvent[], name: string) =>
        rows.filter(({ event }) => event === name).length;
      const phase = (rows: ProofEvent[]) => ({
        completionsRegistered: tally(rows, "completion registered"),
        deliveryAttempts: tally(rows, "delivery blocked"),
        retirementWritesRefused: tally(rows, "retirement write refused"),
        childReleased: rows.filter(isRelease).length,
      });
      const summary = {
        gatewayPids: new Set(all.map(({ pid }) => pid)).size,
        childTurns: new Set(all.map(({ turn: id }) => id)).size,
        firstRegistration: phase(before),
        storedAfterGiveUp,
        secondParentTurn: second.status,
        secondRegistration: phase(after),
        storedAtEnd: storedAssignments(stateDir).length,
        observedSecondsAfterSecondTurn: Math.round((Date.now() - secondAt) / 1000),
      };
      console.log(`RETIREMENT_PROOF_SUMMARY ${JSON.stringify(summary)}`);
      const timeline = all.map(
        ({ at, event }, index) =>
          `${((at - start) / 1000).toFixed(1)}s ${index < before.length ? "first" : "second"}: ${event}`,
      );
      console.log(
        `RETIREMENT_PROOF_TIMELINE ${JSON.stringify(timeline.length > 60 ? [...timeline.slice(0, 20), `... ${timeline.length - 40} more`, ...timeline.slice(-20)] : timeline)}`,
      );
      if (process.env.PROOF_EXPECT_FIXED === "1") {
        expect(summary).toMatchObject({
          gatewayPids: 1,
          childTurns: 1,
          firstRegistration: {
            completionsRegistered: 1,
            deliveryAttempts: 1,
            retirementWritesRefused: 7,
            childReleased: 1,
          },
          storedAfterGiveUp: 1,
          secondParentTurn: "ok",
          secondRegistration: {
            completionsRegistered: 1,
            deliveryAttempts: 0,
            retirementWritesRefused: 0,
            childReleased: 1,
          },
          storedAtEnd: 1,
        });
      }
    } catch (error) {
      console.log(`RETIREMENT_PROOF_REQUESTS ${JSON.stringify(requests)}`);
      console.log(`RETIREMENT_PROOF_EVENTS ${JSON.stringify((await events()).slice(0, 40))}`);
      console.log(`RETIREMENT_PROOF_GATEWAY_LOG_TAIL ${logs().slice(-6000)}`);
      throw error;
    } finally {
      clearInterval(heartbeat);
      releaseChild();
      const stopped = await owner.stop();
      await sockets.close();
      await closeQaHttpServer(server);
      expect(stopped.errors).toEqual([]);
    }
  },
);
