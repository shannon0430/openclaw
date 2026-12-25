// Temporary proof isolation only. Never delegates to an installed credential CLI.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

const TEST_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_AGENT_DIR",
  "OPENCLAW_SKIP_CHANNELS",
  "OPENCLAW_SKIP_GMAIL_WATCHER",
  "OPENCLAW_SKIP_CRON",
  "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
  "OPENCLAW_SKIP_CANVAS_HOST",
  "OPENCLAW_AGENT_HARNESS_FALLBACK",
  "OPENCLAW_QA_CODEX_APP_SERVER_VERSION",
];

export async function prepareRetirementProofIsolation(root, originalEnv, runtime) {
  assert(path.isAbsolute(root) && path.isAbsolute(runtime));
  for (const key of [
    "HOME",
    "USERPROFILE",
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
  ]) {
    assert.equal(typeof originalEnv[key], "string", "missing test-owned path");
    assert(originalEnv[key].startsWith(root + path.sep), "refuse a non-test-owned path");
  }
  const bin = path.join(root, "credential-free-bin");
  const config = path.join(root, "credential-free-config");
  const ghConfig = path.join(config, "gh");
  await fs.mkdir(bin, { recursive: true, mode: 0o700 });
  await fs.mkdir(ghConfig, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(config, "gitconfig"), "", { mode: 0o600 });
  await fs.symlink(runtime, path.join(bin, "node"));
  // No credential executables, even mocks: behavior detection also sees mock
  // command lines. Absence plus a fixture-only PATH fails closed without spawning.
  assert.deepEqual(await fs.readdir(bin), ["node"]);
  assert.equal(await fs.realpath(path.join(bin, "node")), await fs.realpath(runtime));
  const env = {};
  for (const key of TEST_ENV_KEYS) {
    if (originalEnv[key] !== undefined) {
      env[key] = originalEnv[key];
    }
  }
  Object.assign(env, {
    PATH: bin,
    OPENCLAW_PATH_BOOTSTRAPPED: "1",
    GH_CONFIG_DIR: ghConfig,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: path.join(root, "credential-free-cache"),
    GIT_CONFIG_GLOBAL: path.join(config, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: path.join(bin, "credential-denied"),
    SSH_ASKPASS: path.join(bin, "credential-denied"),
    VITEST: "1",
    NODE_ENV: "test",
    TZ: "UTC",
    LANG: "C.UTF-8",
  });
  // No host fallback directories, inherited tokens, proxy credentials, preload,
  // secret provider settings, or Git command/config injection survive this copy.
  assert.equal(env.PATH, bin);
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_SSH_COMMAND",
  ]) {
    assert.equal(Object.hasOwn(env, key), false);
  }
  assert.deepEqual(await fs.readdir(ghConfig), []);
  return { env, bin, ghConfig, verified: true };
}
