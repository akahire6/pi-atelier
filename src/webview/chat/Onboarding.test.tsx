// @vitest-environment happy-dom
import { readySnapshot } from "@shared/protocol/fixtures/builders";
import { describe, expect, it } from "vitest";
import { renderWithStore } from "../platform/testing";
import { OnboardingBanner } from "./Onboarding";

describe("the untrusted banner", () => {
  it("in an untrusted window offers to manage workspace trust", () => {
    const view = renderWithStore(readySnapshot("t", { onboarding: { kind: "untrusted" } }), <OnboardingBanner />);
    expect(view.container.textContent).toContain("Restricted Mode");
    expect(view.container.textContent).toContain("Manage workspace trust");
    view.unmount();
  });

  it("for a chat outside the workspace says so, without a trust button (audit B-9)", () => {
    const view = renderWithStore(
      readySnapshot("t", { onboarding: { kind: "untrusted", outsideWorkspace: true } }),
      <OnboardingBanner />,
    );
    expect(view.container.textContent).toContain("Outside this workspace");
    expect(view.container.textContent).toContain("Open the folder in its own window");
    expect(view.container.textContent).not.toContain("Manage workspace trust");
    view.unmount();
  });
});
