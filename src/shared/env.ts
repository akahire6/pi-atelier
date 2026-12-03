// Environment variable names that no service, setting import or MCP variable may set in Pi's environment: they change
// how Pi, Node, the shell, git or the dynamic loader run, or they belong to Pi Atelier itself (security audit
// 2026-12-03, B-5: an imported `.mcp.json` header named NODE_OPTIONS ran code in every Pi process, and one named
// PIA_PROJECT_TRUST made the bridge trust every project). Names are compared case-insensitively (Windows).

const RESERVED_NAMES = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "IFS",
  "CDPATH",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "ZDOTDIR",
  "COMSPEC",
  "TMPDIR",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "SSH_ASKPASS",
]);

const RESERVED_PREFIXES = [
  "NODE_",
  "NPM_CONFIG_",
  "LD_",
  "DYLD_",
  "PI_",
  "PIA_",
  "ELECTRON_",
  "VSCODE_",
  "GIT_",
  "PYTHON",
];

/** True when Pi Atelier never lets a stored or imported variable of this name into Pi's environment. */
export function isReservedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_NAMES.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** `name`, or `MCP_<name>` when the name is reserved (never reserved itself). */
export function storableEnvName(name: string): string {
  return isReservedEnvName(name) ? `MCP_${name}` : name;
}
