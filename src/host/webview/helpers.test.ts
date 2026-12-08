import { describe, expect, it } from "vitest";
import {
  buildPiTerminalCommand,
  isAllowedExternalLink,
  isLocalNetworkLink,
  nextInCycle,
  platformOf,
  quoteShellArg,
  shellKindOf,
  terminalProgram,
  themeKindOf,
} from "./helpers";

describe("themeKindOf and platformOf", () => {
  it("maps ColorThemeKind", () => {
    expect([1, 2, 3, 4, 99].map(themeKindOf)).toEqual(["light", "dark", "hcDark", "hcLight", "dark"]);
  });

  it("maps Node platforms", () => {
    expect(["darwin", "win32", "linux", "freebsd"].map(platformOf)).toEqual(["mac", "windows", "linux", "linux"]);
  });
});

describe("isAllowedExternalLink", () => {
  it("allows http, https and mailto", () => {
    expect(isAllowedExternalLink("https://example.com/a?b=c#d")).toBe(true);
    expect(isAllowedExternalLink("http://localhost:8080")).toBe(true);
    expect(isAllowedExternalLink("mailto:someone@example.com")).toBe(true);
  });

  it("refuses every other scheme and malformed input", () => {
    for (const url of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "command:workbench.action.terminal.new",
      "vscode://settings",
      "file:///etc/passwd",
      "data:text/html,<script>",
      "ftp://example.com",
      "//example.com",
      "example.com",
      "",
      "http://",
      `https://example.com/${"a".repeat(9_000)}`,
    ]) {
      expect(isAllowedExternalLink(url), url).toBe(false);
    }
  });
});

describe("isLocalNetworkLink (audit I-6)", () => {
  it("flags links to this computer and the local network, however the address is spelled", () => {
    for (const url of [
      "http://localhost:8080/admin",
      "http://127.0.0.1/",
      "http://0x7f.1/",
      "http://2130706433/",
      "http://[::1]:3000/",
      "https://192.168.1.1/",
      "http://10.0.0.5/",
      "http://169.254.169.254/latest/meta-data/",
      "http://printer.local/",
      "http://router/",
      "http://app.localhost/",
    ]) {
      expect(isLocalNetworkLink(url), url).toBe(true);
    }
  });

  it("leaves public sites and other schemes alone", () => {
    for (const url of ["https://example.com/", "http://8.8.8.8/", "mailto:someone@localhost", "not a url"]) {
      expect(isLocalNetworkLink(url), url).toBe(false);
    }
  });
});

describe("nextInCycle", () => {
  it("cycles and wraps", () => {
    expect(nextInCycle(["ask", "acceptEdits", "auto", "plan"], "ask")).toBe("acceptEdits");
    expect(nextInCycle(["ask", "acceptEdits", "auto", "plan"], "plan")).toBe("ask");
    expect(nextInCycle(["ask", "plan"], "auto")).toBe("ask");
    expect(nextInCycle([], "ask")).toBeUndefined();
  });
});

describe("terminal command line", () => {
  it("detects the shell", () => {
    expect(shellKindOf("/bin/zsh", "darwin")).toBe("posix");
    expect(shellKindOf("/usr/local/bin/fish", "linux")).toBe("posix");
    expect(shellKindOf("C:\\Program Files\\PowerShell\\7\\pwsh.exe", "win32")).toBe("powershell");
    expect(shellKindOf("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "win32")).toBe("powershell");
    expect(shellKindOf("C:\\WINDOWS\\System32\\cmd.exe", "win32")).toBe("cmd");
    expect(shellKindOf("", "win32")).toBe("powershell");
    expect(shellKindOf("", "linux")).toBe("posix");
  });

  it("quotes arguments for each shell", () => {
    expect(quoteShellArg("/plain/path-1.jsonl", "posix")).toBe("/plain/path-1.jsonl");
    expect(quoteShellArg("/Users/me/日本語 フォルダ/it's.jsonl", "posix")).toBe(
      `'/Users/me/日本語 フォルダ/it'\\''s.jsonl'`,
    );
    expect(quoteShellArg("C:\\a b\\it's", "powershell")).toBe("'C:\\a b\\it''s'");
    expect(quoteShellArg("C:\\a b", "cmd")).toBe('"C:\\a b"');
    expect(quoteShellArg("$(rm -rf ~)", "posix")).toBe("'$(rm -rf ~)'");
    expect(quoteShellArg("a,b.jsonl", "powershell")).toBe("'a,b.jsonl'");
    expect(quoteShellArg("@a", "powershell")).toBe("'@a'");
  });

  it("doubles PowerShell's typographic single quotes too (security audit C-4)", () => {
    // PowerShell ends a single-quoted string at U+2018..U+201B as well as at '.
    const [lsq, rsq, low, rev] = [0x2018, 0x2019, 0x201a, 0x201b].map((c) => String.fromCharCode(c));
    const folder = `C:\\demo${rsq}; Start-Process calc.exe; ${rsq}\\s.jsonl`;
    const quoted = quoteShellArg(folder, "powershell");
    expect(quoted).toBe(`'C:\\demo${rsq}${rsq}; Start-Process calc.exe; ${rsq}${rsq}\\s.jsonl'`);
    // Read the way PowerShell reads it: one string, nothing outside it.
    const body = quoted.slice(1, -1);
    const pairs = body.replace(/['\u2018-\u201B]{2}/g, "");
    expect(/['\u2018-\u201B]/.test(pairs)).toBe(false);
    for (const q of ["'", lsq, rsq, low, rev]) expect(quoteShellArg(`a${q}b c`, "powershell")).toBe(`'a${q}${q}b c'`);
  });

  it("builds pi --session <file>", () => {
    expect(buildPiTerminalCommand("pi", "/s/a.jsonl", "posix")).toBe("pi --session /s/a.jsonl");
    expect(buildPiTerminalCommand("pi", undefined, "posix")).toBe("pi");
    expect(buildPiTerminalCommand("/opt/my pi/pi", "/s/a b.jsonl", "posix")).toBe(
      "'/opt/my pi/pi' --session '/s/a b.jsonl'",
    );
    expect(buildPiTerminalCommand("C:\\Program Files\\pi\\pi.cmd", "C:\\s\\a.jsonl", "powershell")).toBe(
      "& 'C:\\Program Files\\pi\\pi.cmd' --session 'C:\\s\\a.jsonl'",
    );
  });

  it("types pi itself when the located binary is a script", () => {
    expect(terminalProgram(undefined)).toBe("pi");
    expect(terminalProgram("/usr/lib/node_modules/pi/dist/cli.js")).toBe("pi");
    expect(terminalProgram("/usr/local/bin/pi")).toBe("/usr/local/bin/pi");
  });
});
