// The thinking level picker (design §9): only the levels the current model accepts (`model.thinkingLevels`), hidden
// when the model does not reason. Choosing one sends `thinking.set`. A VS Code keybinding (Alt+T, ⌃⌘T on macOS) cycles
// it too.

import type { ThinkingLevel } from "@shared/protocol/common";
import * as l10n from "@vscode/l10n";
import { useState } from "react";
import { boundChord, chordLabels, useHostInfo, useRequest, useShallow, useSnapshot, useUiAction } from "../platform";
import { Button, Codicon, Menu } from "../ui";
import { thinkingLevelLabel } from "./labels";

export function ThinkingPicker() {
  const request = useRequest();
  const { platform } = useHostInfo();
  const [open, setOpen] = useState(false);
  const { reasoning, level, levels } = useSnapshot(
    useShallow((s) => ({
      reasoning: s.model?.reasoning ?? false,
      level: s.model?.thinking ?? null,
      levels: s.model?.thinkingLevels ?? null,
    })),
  );

  useUiAction("openPicker", (action) => {
    if (action.picker === "thinking") setOpen(true);
  });

  if (!reasoning || !levels || levels.length < 2 || level === null) return null;

  const label = thinkingLevelLabel(level);
  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="pia-picker pia-picker--thinking"
            data-level={level}
            aria-label={l10n.t("Thinking level: {0}", label)}
            title={l10n.t(
              "Thinking level ({0} cycles)",
              chordLabels(boundChord("cycleThinkingLevel", platform), platform).join(platform === "mac" ? "" : "+"),
            )}
          >
            <Codicon name="lightbulb" />
            <span className="pia-picker__label">{label}</span>
            <Codicon name="chevron-down" className="pia-picker__chevron" />
          </Button>
        }
      />
      <Menu.Popup side="top" align="start">
        <Menu.Group>
          <Menu.GroupLabel>{l10n.t("Thinking level")}</Menu.GroupLabel>
          <Menu.RadioGroup
            value={level}
            onValueChange={(value: ThinkingLevel) => {
              if (value !== level) void request({ kind: "thinking.set", level: value }).catch(() => {});
            }}
          >
            {levels.map((option) => (
              <Menu.RadioItem key={option} value={option} closeOnClick>
                {thinkingLevelLabel(option)}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Group>
      </Menu.Popup>
    </Menu.Root>
  );
}
