import { describe, expect, it } from "vitest";
import { LOG_TEXT_MAX, logText, logUrl, redactSecrets } from "./logText";

describe("logText", () => {
  it("keeps ordinary commands as they are, on one line", () => {
    expect(logText("cd /work/app &&\n  npm test -- --grep 'auth'")).toBe("cd /work/app && npm test -- --grep 'auth'");
    expect(logText("PATH=/usr/bin:$PATH make")).toBe("PATH=/usr/bin:$PATH make");
    expect(logText("git log -p --author=alice")).toBe("git log -p --author=alice");
  });

  it("hides credential variables, credential options, curl's -u and URL queries", () => {
    expect(logText("GH_TOKEN=ghp_1234567890 gh release list")).toBe("GH_TOKEN=*** gh release list");
    expect(logText('OVSX_PAT="abc def" npx ovsx publish')).toBe("OVSX_PAT=*** npx ovsx publish");
    expect(logText("export DB_PASSWORD='p a s s'; run")).toBe("export DB_PASSWORD=***; run");
    expect(logText("tool --api-key sk-1234567 --token=t-999999 --model m")).toBe(
      "tool --api-key *** --token=*** --model m",
    );
    expect(logText("curl -u alice:s3cr3t https://x.example.com/a?key=K1&sig=S2")).toBe(
      "curl -u *** https://x.example.com/a?…",
    );
    expect(logText('curl -H "Authorization: Bearer eyJhbGciOi.payload.sig" x')).not.toContain("eyJhbGciOi");
  });

  it("shows invisible characters and unusual spaces", () => {
    expect(logText("ls\r#; touch pwned")).toBe("ls⟨U+000D⟩#; touch pwned");
    expect(logText(`echo${String.fromCharCode(0xa0)}hi${String.fromCharCode(0x202e)}`)).toBe("echo⟨U+00A0⟩hi⟨U+202E⟩");
  });

  it("cuts long text", () => {
    const text = logText("x".repeat(LOG_TEXT_MAX * 2));
    expect(Array.from(text)).toHaveLength(LOG_TEXT_MAX);
    expect(text.endsWith("…")).toBe(true);
  });
});

describe("logUrl", () => {
  it("drops user info, query and fragment", () => {
    expect(logUrl("https://user:pw@docs.example.com:8443/a/b?token=x#frag")).toBe(
      "https://docs.example.com:8443/a/b?…",
    );
    expect(logUrl("https://docs.example.com/a/b")).toBe("https://docs.example.com/a/b");
    expect(logUrl("not a url?secret=1")).toBe("not a url?…");
  });
});

describe("redactSecrets", () => {
  it("is still exported from the launcher for its callers", async () => {
    const launcher = await import("./pi/launcher");
    expect(launcher.redactSecrets).toBe(redactSecrets);
  });
});
