// Process-wide bridge state.
//
// Pi replaces the whole extension runtime on `/reload` (and re-imports this module), but the host's token,
// trust decision, configuration and plan mode must survive that: the host's values are read once (and
// removed), so they can only be recovered from here. The state lives on `globalThis` under a registered
// symbol, which every copy of this module resolves to the same slot.
//
// The host hands the token over in its one-time secrets file (../common/secretsFile.ts), not in the
// environment: Pi's original environment block stays readable by its children (`ps eww $PPID`,
// `/proc/$PPID/environ`) whatever `process.env` says. `PIA_BRIDGE_TOKEN` in the environment is still accepted
// (tests and manual runs) and removed from `process.env`.
//
// The token is not a secret from other Pi extensions (they share the process); it prevents accidents and
// spoofing through dialog titles, and keeps the value out of `bash` tool children (see `readEnvironment`).

import {
  BRIDGE_ENV,
  type BridgeConfig,
  type BridgeSessionReason,
  DEFAULT_BRIDGE_CONFIG,
  isValidToken,
} from "@shared/protocol/bridge";
import { takeHandedOver } from "../common/secretsFile";

/** The host's project-trust decision. `:remember` asks Pi to save it for this folder. */
export type TrustDecision = "yes" | "no" | "yes:remember" | "no:remember" | "undecided";

export interface PlanState {
  active: boolean;
  hideWriteTools: boolean;
  /** Active tools saved when write tools were hidden; restored on leaving plan mode. */
  toolsBefore?: string[];
}

export interface BridgeState {
  /** The host's token, or undefined when it was missing or malformed (then every gated call is blocked). */
  token: string | undefined;
  /** What the environment said about the token, for diagnostics. */
  tokenProblem?: "missing" | "invalid";
  trust: TrustDecision;
  config: BridgeConfig;
  plan: PlanState;
  /** True once any op has been received. The first op is a hello probe when it is `ping` (see ops.ts). */
  opSeen: boolean;
  /** Reason of the most recent `session_start`, reused when the hello is re-sent. */
  lastReason: BridgeSessionReason;
}

const STATE_KEY = Symbol.for("pi-atelier.bridge.state.v1");

type Env = Record<string, string | undefined>;

/**
 * Reads the host's values once — from the secrets file (`handed`) first, else from the environment — and
 * removes them from the environment, so child processes of the `bash` tool never inherit them.
 */
export function readEnvironment(env: Env, handed: Env = {}): Pick<BridgeState, "token" | "tokenProblem" | "trust"> {
  const rawToken = handed[BRIDGE_ENV.token] ?? env[BRIDGE_ENV.token];
  const rawTrust = handed[BRIDGE_ENV.projectTrust] ?? env[BRIDGE_ENV.projectTrust];
  delete env[BRIDGE_ENV.token];
  delete env[BRIDGE_ENV.projectTrust];

  const tokenOk = isValidToken(rawToken);
  return {
    token: tokenOk ? rawToken : undefined,
    ...(tokenOk ? {} : { tokenProblem: rawToken === undefined ? ("missing" as const) : ("invalid" as const) }),
    trust: parseTrust(rawTrust),
  };
}

/**
 * `yes` / `no` (optionally with `:remember`) from the host; absent means undecided. Anything else fails
 * closed to `no`.
 */
export function parseTrust(value: string | undefined): TrustDecision {
  if (value === undefined || value === "") return "undecided";
  const [decision, flag] = value.split(":", 2);
  const remember = flag === "remember";
  if (flag !== undefined && !remember) return "no";
  if (decision === "yes") return remember ? "yes:remember" : "yes";
  return remember ? "no:remember" : "no";
}

/** The shared state, created from the environment on first use in this process. */
export function bridgeState(env: Env = process.env): BridgeState {
  const slot = globalThis as unknown as Record<symbol, BridgeState | undefined>;
  let state = slot[STATE_KEY];
  if (!state) {
    state = {
      ...readEnvironment(env, takeHandedOver([BRIDGE_ENV.token, BRIDGE_ENV.projectTrust], env)),
      config: { ...DEFAULT_BRIDGE_CONFIG },
      plan: { active: false, hideWriteTools: false },
      opSeen: false,
      lastReason: "startup",
    };
    slot[STATE_KEY] = state;
  } else {
    // A later load (reload) must still scrub anything that reappeared in the environment.
    delete env[BRIDGE_ENV.token];
    delete env[BRIDGE_ENV.projectTrust];
  }
  return state;
}

/** Test helper: forget the process-wide state. */
export function resetBridgeStateForTests(): void {
  const slot = globalThis as unknown as Record<symbol, BridgeState | undefined>;
  delete slot[STATE_KEY];
}
