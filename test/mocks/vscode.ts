// Minimal stand-in for the `vscode` module in unit tests (aliased in vitest.config.ts).
// Keep host logic in vscode-free modules and inject what it needs; files that touch the
// real API should stay thin adapters covered by the integration tests instead.
// Owned by the integrator: ask before extending.

export class EventEmitter<T> {
  private listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class Disposable {
  constructor(private readonly callOnDispose: () => void) {}
  static from(...items: { dispose(): unknown }[]): Disposable {
    return new Disposable(() => {
      for (const item of items) item.dispose();
    });
  }
  dispose(): void {
    this.callOnDispose();
  }
}

export const Uri = {
  file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => `file://${fsPath}` }),
  parse: (value: string) => ({ scheme: value.split(":")[0] ?? "", path: value, fsPath: value, toString: () => value }),
};

export const l10n = {
  t: (message: string, ...args: unknown[]) =>
    message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)] ?? "")),
};

export const env = { language: "en" };
export const workspace = { isTrusted: true, workspaceFolders: undefined as undefined | unknown[] };
export const window = {};
export const commands = {};
