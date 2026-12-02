// End to end: detection → generated models.json → accepted by the REAL Pi (`pi --list-models` through
// src/host/services/piCli.ts) → a session streams from the mock server with the generated compat.
// Everything happens in a temp agent dir (PI_CODING_AGENT_DIR); the real ~/.pi/agent is never touched.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyProposal, readConfigFile } from "../../src/host/services/config/apply";
import { candidateEndpoints, detectEndpoints } from "../../src/host/services/models/detect";
import { parseModelsJson, proposeAddModels, proposeDefaultModel } from "../../src/host/services/models/generate";
import { proposeCompactionOverride } from "../../src/host/services/models/tuning";
import { type PiCliCommand, piListModels } from "../../src/host/services/piCli";
import { type MockOpenAIServer, startMockOpenAIServer, text, thinking } from "../mocks/openai-server";
import { assertNotRealPiHome, createPiSandbox, PiHarness, type PiSandbox, piCliPath } from "../mocks/pi-harness";

const USER_MODELS_JSON = `{
  // The user's own provider: it must survive our edit untouched.
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:9/v1", // nothing listens here
      "api": "openai-completions",
      "apiKey": "none",
      "compat": { "supportsDeveloperRole": false, "supportsStore": false, "maxTokensField": "max_tokens" },
      "models": [
        { "id": "other-model", "contextWindow": 32768, "maxTokens": 4096 },
      ],
    },
  },
}
`;

let server: MockOpenAIServer;
let sandbox: PiSandbox;
let pi: PiHarness | undefined;
let backupDir: string;
const cli: PiCliCommand = { command: process.execPath, prefixArgs: [piCliPath()] };

beforeEach(async () => {
  server = await startMockOpenAIServer({
    personality: "llamacpp",
    modelId: "qwen3-coder",
    nCtx: 65_536,
    nCtxTrain: 1_048_576,
    caps: { reasoning: true, reasoningEffortLevels: ["none", "low", "medium", "high"] },
  });
  sandbox = createPiSandbox({ baseUrl: "http://127.0.0.1:9/v1" });
  assertNotRealPiHome(sandbox.agentDir, "agent dir");
  fs.writeFileSync(path.join(sandbox.agentDir, "models.json"), USER_MODELS_JSON);
  backupDir = path.join(sandbox.root, "global-storage", "config-backups");
});

afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await server.close();
  sandbox.cleanup();
});

const listModels = () => piListModels(cli, { env: sandbox.env, cwd: sandbox.cwd, timeoutMs: 45_000 });

describe("generated models.json with the real Pi", () => {
  it("is accepted by `pi --list-models`, keeps the user's comments, and a session streams from it", async () => {
    // Detection, exactly as the command does it (the mock listens on a random port, so it is a user endpoint).
    const targets = candidateEndpoints({ userEndpoints: [server.url], includeDefaults: false });
    const before = await readConfigFile(path.join(sandbox.agentDir, "models.json"));
    const parsed = parseModelsJson(before.text);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const [endpoint] = await detectEndpoints(targets, { modelsJson: parsed.json });
    expect(endpoint).toMatchObject({ status: "ok", kind: "llamacpp", existingProviderIds: [] });
    if (!endpoint?.kind) throw new Error("not detected");

    const added = proposeAddModels({
      file: before,
      kind: endpoint.kind,
      origin: endpoint.origin,
      models: endpoint.models,
    });
    const providerId = `llamacpp-${new URL(server.url).port}`;
    expect(added.providerId).toBe(providerId);
    if (!added.proposal) throw new Error("no proposal");

    // Write with validation by the real Pi.
    const result = await applyProposal(added.proposal, {
      backupDir,
      validate: async () => {
        const listed = await listModels();
        return listed.loadError ? { ok: false, message: listed.loadError } : { ok: true };
      },
    });
    expect(result).toMatchObject({ ok: true });
    const after = fs.readFileSync(path.join(sandbox.agentDir, "models.json"), "utf8");
    expect(after).toContain("// The user's own provider: it must survive our edit untouched.");
    expect(after).toContain('"baseUrl": "http://127.0.0.1:9/v1", // nothing listens here');
    expect(after).toContain('{ "id": "other-model", "contextWindow": 32768, "maxTokens": 4096 },');

    const listed = await listModels();
    expect(listed.result.code).toBe(0);
    expect(listed.loadError).toBeUndefined();
    expect(listed.models).toEqual(
      expect.arrayContaining([
        { provider: "local", model: "other-model", context: "32.8K", maxOut: "4.1K", thinking: false, images: false },
        // Runtime context (65536), not the 1M trained maximum; reasoning on.
        {
          provider: providerId,
          model: "qwen3-coder",
          context: "65.5K",
          maxOut: "16.4K",
          thinking: true,
          images: false,
        },
      ]),
    );

    // Default model and a compaction override in settings.json (strict JSON, under Pi's lock).
    const settingsPath = path.join(sandbox.agentDir, "settings.json");
    const defaultModel = proposeDefaultModel({
      settingsFile: await readConfigFile(settingsPath),
      modelKey: `${providerId}/qwen3-coder`,
    });
    if (!defaultModel.ok) throw new Error(defaultModel.code);
    expect(await applyProposal(defaultModel.proposal, { backupDir, lock: "pi-settings" })).toMatchObject({ ok: true });
    const tuning = proposeCompactionOverride({
      settingsFile: await readConfigFile(settingsPath),
      modelKey: `${providerId}/qwen3-coder`,
      contextWindow: 16_384,
    });
    if (!tuning.ok) throw new Error(tuning.code);
    expect(await applyProposal(tuning.proposal, { backupDir, lock: "pi-settings" })).toMatchObject({ ok: true });
    expect(fs.existsSync(`${settingsPath}.lock`)).toBe(false);

    // A session streams from the generated provider with its compat.
    server.enqueue([thinking("one word"), text("Hello from the generated provider")]);
    pi = await PiHarness.start({ sandbox, args: ["--thinking", "low"] });
    const state = (await pi.request({ type: "get_state" })) as { model?: { provider?: string; id?: string } };
    expect(state.model).toMatchObject({ provider: providerId, id: "qwen3-coder" });
    const outcome = await pi.promptAndSettle("Say hello");
    expect(outcome.text).toContain("Hello from the generated provider");
    const body = server.requests[0]?.body ?? {};
    expect(body).toMatchObject({ model: "qwen3-coder", stream: true, reasoning_effort: "low" });
    expect(body).toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body).not.toHaveProperty("store");
    expect(server.requests[0]?.messages[0]?.role).toBe("system");
  });

  it("rolls back a models.json that Pi cannot load (Pi exits 0 and warns on stderr)", async () => {
    const file = await readConfigFile(path.join(sandbox.agentDir, "models.json"));
    // A proposal whose text is broken JSON, as a stand-in for any change Pi rejects.
    const broken = {
      ...(proposeAddModels({
        file,
        kind: "llamacpp",
        origin: server.url,
        models: [{ id: "x", vision: false, reasoning: { mode: "none" }, contextWindow: 8192 }],
      }).proposal as NonNullable<ReturnType<typeof proposeAddModels>["proposal"]>),
      after: '{ "providers": { "x": ',
    };

    const listedBroken: { code: number | null; loadError?: string }[] = [];
    const result = await applyProposal(broken, {
      backupDir,
      validate: async () => {
        const listed = await listModels();
        listedBroken.push({ code: listed.result.code, ...(listed.loadError ? { loadError: listed.loadError } : {}) });
        return listed.loadError ? { ok: false, message: listed.loadError } : { ok: true };
      },
    });
    expect(listedBroken[0]?.code).toBe(0);
    expect(listedBroken[0]?.loadError).toContain("Failed to parse models.json");
    expect(result).toMatchObject({ ok: false, reason: "validation-failed" });
    expect(fs.readFileSync(path.join(sandbox.agentDir, "models.json"), "utf8")).toBe(USER_MODELS_JSON);
  });
});
