// A mock extension host for the settings harness: answers every intent with a canned reply after a short delay
// and imitates its effects with patches (a proposal appears in the bar, "Review diff and save" succeeds, a test
// search runs). Development tool only.

import type { ConfigProposal, ProposalSummaryItem } from "@shared/proposals";
import type { SettingsHostMsg, SettingsIntentName, SettingsSnapshot, SettingsWebMsg } from "@shared/protocol/settings";
import { SETTINGS_FIXTURES } from "../fixtures";
import { MemorySettingsHost } from "../host";

type Intent = Extract<SettingsWebMsg, { type: "intent" }>;
type Patch = Extract<SettingsHostMsg, { type: "patch" }>["patch"];

export interface MockLogEntry {
  at: number;
  name: SettingsIntentName;
  payload: unknown;
  reply?: unknown;
}

export class MockSettingsHost extends MemorySettingsHost {
  private snapshot: SettingsSnapshot | null;
  private counter = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  readonly log: MockLogEntry[] = [];
  onLog: (() => void) | undefined;

  constructor(
    snapshot: SettingsSnapshot | null,
    private readonly latencyMs = 250,
  ) {
    super();
    this.snapshot = snapshot ? structuredClone(snapshot) : null;
    this.onPost = (message) => this.receive(message);
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.onPost = undefined;
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }

  private receive(message: SettingsWebMsg): void {
    if (message.type === "ready") {
      const snapshot = this.snapshot;
      if (snapshot) this.later(30, () => this.emit({ type: "snapshot", snapshot: structuredClone(snapshot) }));
      return;
    }
    const entry: MockLogEntry = { at: Date.now(), name: message.name, payload: message.payload };
    this.log.push(entry);
    this.onLog?.();
    this.handle(message, (data, delay = this.latencyMs) => {
      this.later(delay, () => {
        entry.reply = data;
        this.onLog?.();
        this.emit({ type: "reply", reqId: message.reqId, name: message.name, ok: true, data } as SettingsHostMsg);
      });
      return true;
    });
  }

  private patch(change: (snapshot: SettingsSnapshot) => Patch): void {
    const current = this.snapshot;
    if (!current) return;
    const patch = change(structuredClone(current));
    const rev = current.rev + 1;
    this.snapshot = { ...current, ...patch, rev };
    this.emit({ type: "patch", rev, patch: structuredClone(patch) });
  }

  private propose(name: string, summary: ProposalSummaryItem[]): ConfigProposal {
    const mcp = name.startsWith("mcp.");
    const proposal: ConfigProposal = {
      id: `mock-${++this.counter}`,
      target: {
        kind: mcp
          ? "mcp.json"
          : name === "models.proposeDefault" || name === "models.proposeTuning"
            ? "settings.json"
            : "models.json",
        path: mcp
          ? "~/.pi/agent/mcp.json"
          : name === "models.proposeDefault" || name === "models.proposeTuning"
            ? "~/.pi/agent/settings.json"
            : "~/.pi/agent/models.json",
        scope: "user",
        exists: true,
      },
      kind: mcp ? "update-mcp-server" : "update-model",
      baseHash: "mock",
      before: "",
      after: "",
      summary,
      affectsCli: true,
      followUp: [],
      createdAt: Date.now(),
    };
    this.patch((s) => ({ proposals: [...s.proposals, proposal] }));
    return proposal;
  }

  private handle(intent: Intent, reply: (data: unknown, delay?: number) => true): boolean {
    const p = intent.payload as Record<string, unknown>;
    const modelKey = typeof p.modelKey === "string" ? p.modelKey : "";
    switch (intent.name) {
      case "models.detect":
        this.patch(() => ({ models: { ...(this.snapshot as SettingsSnapshot).models, detecting: true } }));
        this.later(900, () => this.patch((s) => ({ models: { ...s.models, detecting: false } })));
        return reply({ endpoints: this.snapshot?.models.endpoints ?? [] }, 900);
      case "models.addEndpoint":
        return reply({
          endpoint: {
            origin: String(p.url),
            source: "user",
            status: "absent",
            models: [],
            warnings: [],
            hasKey: false,
            existingProviderIds: [],
          },
        });
      case "models.setEndpointKey":
      case "models.clearEndpointKey": {
        const set = intent.name === "models.setEndpointKey";
        this.patch((s) => ({
          models: {
            ...s.models,
            endpoints: s.models.endpoints.map((e) => (e.origin === p.origin ? { ...e, hasKey: set } : e)),
          },
        }));
        const endpoint = this.snapshot?.models.endpoints.find((e) => e.origin === p.origin);
        return reply({ endpoint });
      }
      case "models.proposeAdd":
        return reply({
          proposal: this.propose(intent.name, [{ code: "provider-added", params: { providerId: "llamacpp-8080" } }]),
          missingContextWindow: [],
        });
      case "models.proposeEdit":
      case "models.proposeCompat":
        return reply({ proposal: this.propose(intent.name, [{ code: "model-updated", params: { modelKey } }]) });
      case "models.proposeRemove":
        return reply({ proposal: this.propose(intent.name, [{ code: "model-removed", params: { modelKey } }]) });
      case "models.proposeDefault":
        return reply({ proposal: this.propose(intent.name, [{ code: "default-model-set", params: { modelKey } }]) });
      case "models.proposeTuning":
        return reply({
          proposal: this.propose(intent.name, [{ code: "compaction-override-set", params: { modelKey } }]),
        });
      case "models.checkHealth": {
        const health = { state: "ok", checkedAt: Date.now(), latencyMs: 14 } as const;
        this.later(this.latencyMs, () =>
          this.patch((s) => ({ models: { ...s.models, health: { ...s.models.health, [modelKey]: health } } })),
        );
        return reply({ health });
      }
      case "models.deepCheck": {
        this.patch((s) => ({ models: { ...s.models, checking: [...s.models.checking, modelKey] } }));
        const result = {
          checkedAt: Date.now(),
          ok: true,
          ttftMs: 820,
          tokensPerSecond: 38.5,
          toolCallOk: true,
          usageReported: true,
          reasoningSeparated: true,
          suggestions: [],
        };
        this.later(1500, () =>
          this.patch((s) => ({
            models: {
              ...s.models,
              checking: s.models.checking.filter((k) => k !== modelKey),
              deepChecks: { ...s.models.deepChecks, [modelKey]: result },
            },
          })),
        );
        return reply({ result }, 1500);
      }
      case "mcp.refresh":
        this.patch((s) => ({ mcp: { ...s.mcp, status: { ...s.mcp.status, state: "refreshing" } } }));
        this.later(1200, () =>
          this.patch((s) => ({ mcp: { ...s.mcp, status: { state: "done", checkedAt: Date.now(), errors: [] } } })),
        );
        return reply({}, 1200);
      case "mcp.scanImports": {
        const candidates =
          SETTINGS_FIXTURES.find((f) => f.id === "settings/mcp-import")?.snapshot()?.mcp.importCandidates ?? [];
        this.patch((s) => ({ mcp: { ...s.mcp, importCandidates: candidates } }));
        return reply({ candidates });
      }
      case "mcp.proposeAdd":
      case "mcp.proposeUpdate":
      case "mcp.proposeExposure":
        return reply({
          proposal: this.propose(intent.name, [{ code: "mcp-exposure-set", params: { server: String(p.name ?? "") } }]),
        });
      case "mcp.proposeRemove":
        return reply({
          proposal: this.propose(intent.name, [{ code: "mcp-server-removed", params: { server: String(p.name) } }]),
        });
      case "mcp.proposePreset":
        return reply({
          proposal: this.propose(intent.name, [{ code: "mcp-server-added", params: { server: "brave-search" } }]),
        });
      case "mcp.proposeImport":
        return reply({
          proposal: this.propose(intent.name, [
            { code: "mcp-server-added", params: { server: (p.names as string[]).join(", ") } },
          ]),
          errors: [],
        });
      case "mcp.login":
        return reply({ started: true });
      case "mcp.setSecret":
        this.patch((s) => ({
          mcp: {
            ...s.mcp,
            servers: s.mcp.servers.map((server) => ({
              ...server,
              missingEnv: server.missingEnv.filter((n) => n !== p.variable),
            })),
            presets: s.mcp.presets.map((preset) => ({
              ...preset,
              missingEnv: preset.missingEnv.filter((n) => n !== p.variable),
            })),
          },
        }));
        return reply({});
      case "proposal.apply":
        // The real host shows the diff and a modal Save first; the mock saves at once.
        this.later(700, () => this.patch((s) => ({ proposals: s.proposals.filter((x) => x.id !== p.proposalId) })));
        return reply({ result: { ok: true, proposalId: String(p.proposalId), newHash: "mock2" } }, 700);
      case "proposal.discard":
        this.patch((s) => ({ proposals: s.proposals.filter((x) => x.id !== p.proposalId) }));
        return reply({});
      case "proposal.discardAll":
        this.patch(() => ({ proposals: [] }));
        return reply({});
      case "web.update":
        this.patch((s) => ({ web: { ...s.web, ...(p as Partial<SettingsSnapshot["web"]>) } }));
        return reply({});
      case "web.setKey":
      case "web.clearKey": {
        const set = intent.name === "web.setKey";
        const provider = p.provider as keyof SettingsSnapshot["web"]["keys"];
        this.patch((s) => ({
          web: { ...s.web, keys: { ...s.web.keys, [provider]: { set, source: set ? "secret-storage" : null } } },
        }));
        return reply({});
      }
      case "web.test": {
        const provider = p.provider as SettingsSnapshot["web"]["provider"];
        this.patch((s) => ({ web: { ...s.web, test: { provider, state: "running", at: Date.now() } } }));
        const result = { provider, state: "ok", at: Date.now(), latencyMs: 380, resultCount: 5 } as const;
        this.later(800, () => this.patch((s) => ({ web: { ...s.web, test: result } })));
        return reply({ result }, 800);
      }
      case "permissions.setDefaultMode":
        this.patch((s) => ({ permissions: { ...s.permissions, defaultMode: p.mode as never } }));
        return reply({});
      case "permissions.removeRule":
        this.patch((s) => ({
          permissions: { ...s.permissions, rules: s.permissions.rules.filter((r) => r.id !== p.id) },
        }));
        return reply({});
      case "permissions.update":
        this.patch((s) => ({ permissions: { ...s.permissions, ...(p as Partial<SettingsSnapshot["permissions"]>) } }));
        return reply({});
      case "advanced.update":
        this.patch((s) => ({
          advanced: {
            ...s.advanced,
            ...(typeof p.checkpointsEnabled === "boolean"
              ? { checkpoints: { ...s.advanced.checkpoints, enabled: p.checkpointsEnabled } }
              : {}),
            ...(typeof p.guardEnabled === "boolean" ? { guard: { ...s.advanced.guard, enabled: p.guardEnabled } } : {}),
          },
        }));
        return reply({});
      case "advanced.clearCheckpoints":
        this.patch((s) => ({ advanced: { ...s.advanced, checkpoints: { ...s.advanced.checkpoints, bytesUsed: 0 } } }));
        return reply({ bytesFreed: this.snapshot?.advanced.checkpoints.bytesUsed ?? 0 });
      default:
        return reply({});
    }
  }
}
