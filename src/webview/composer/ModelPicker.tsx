// The model picker (design §9): the current model with its server health, and a searchable list from `model.list`
// grouped by provider, with context window, vision, reasoning and local badges. Choosing one sends `model.set`.
// The search field is IME-safe: arrows and Enter never act while text is being composed.

import type { ModelOptionVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  createCompositionGuard,
  matchesChord,
  useFormat,
  useHostInfo,
  useRequest,
  useSnapshot,
  useUiAction,
} from "../platform";
import { Badge, Button, Codicon, cx, Popover, Spinner, TextInput } from "../ui";
import { healthLabel } from "./labels";

interface ListState {
  status: "idle" | "loading" | "ready" | "error";
  models: readonly ModelOptionVM[];
}

const keyOf = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

/** Models matching the filter, grouped by provider in the order the host listed them. */
export function groupModels(
  models: readonly ModelOptionVM[],
  filter: string,
): Array<{ provider: string; models: ModelOptionVM[] }> {
  const q = filter.trim().toLowerCase();
  const groups = new Map<string, ModelOptionVM[]>();
  for (const model of models) {
    const haystack = `${model.provider} ${model.id} ${model.name ?? ""}`.toLowerCase();
    if (q && !q.split(/\s+/).every((part) => haystack.includes(part))) continue;
    const list = groups.get(model.provider) ?? [];
    list.push(model);
    groups.set(model.provider, list);
  }
  return [...groups].map(([provider, list]) => ({ provider, models: list }));
}

interface ModelOptionProps {
  model: ModelOptionVM;
  active: boolean;
  id: string;
  onHover(): void;
  onChoose(): void;
}

function ModelOption({ model, active, id, onHover, onChoose }: ModelOptionProps) {
  const format = useFormat();
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection goes through the search field (aria-activedescendant)
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={model.current}
      className={cx("pia-model-option", active && "is-active")}
      data-key={keyOf(model)}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={() => {
        if (!active) onHover();
      }}
      onClick={onChoose}
    >
      <Codicon name={model.current ? "check" : "blank"} className="pia-model-option__check" />
      <span className="pia-model-option__text">
        <span className="pia-model-option__name">{model.name ?? model.id}</span>
        <span className="pia-model-option__meta">
          <span className="pia-mono">{model.id}</span>
          {model.contextWindow !== undefined && (
            <span>{l10n.t("{0} context", format.tokens(model.contextWindow))}</span>
          )}
        </span>
      </span>
      <span className="pia-model-option__badges">
        {model.local && (
          <Badge tone="outline" icon="vm">
            {l10n.t({ message: "Local", comment: ["Badge: the model runs on this machine"] })}
          </Badge>
        )}
        {model.vision && (
          <Badge tone="outline" icon="eye">
            {l10n.t({ message: "Vision", comment: ["Badge: the model accepts images"] })}
          </Badge>
        )}
        {model.reasoning && (
          <Badge tone="outline" icon="lightbulb">
            {l10n.t({ message: "Reasoning", comment: ["Badge: the model supports thinking levels"] })}
          </Badge>
        )}
      </span>
    </div>
  );
}

export function ModelPicker() {
  const model = useSnapshot((s) => s.model);
  const request = useRequest();
  const { platform } = useHostInfo();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ListState>({ status: "idle", models: [] });
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const guard = useMemo(() => createCompositionGuard(), []);
  const generation = useRef(0);

  useUiAction("openPicker", (action) => {
    if (action.picker === "model") setOpen(true);
  });

  const load = () => {
    const current = ++generation.current;
    setList((prev) => ({ status: "loading", models: prev.models }));
    request({ kind: "model.list" }, { toast: false }).then(
      (reply) => {
        if (generation.current === current) setList({ status: "ready", models: reply.models });
      },
      () => {
        if (generation.current === current) setList((prev) => ({ status: "error", models: prev.models }));
      },
    );
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload each time the picker opens
  useEffect(() => {
    if (!open) return;
    setFilter("");
    load();
  }, [open]);

  const groups = useMemo(() => groupModels(list.models, filter), [list.models, filter]);
  const flat = useMemo(() => groups.flatMap((group) => group.models), [groups]);
  const activeIndex = Math.min(active, Math.max(0, flat.length - 1));

  // Start on the current model when the list arrives or the filter changes.
  useEffect(() => {
    const current = flat.findIndex((m) => m.current);
    setActive(current === -1 ? 0 : current);
  }, [flat]);

  const choose = (option: ModelOptionVM | undefined) => {
    if (!option) return;
    setOpen(false);
    if (!option.current) void request({ kind: "model.set", provider: option.provider, id: option.id }).catch(() => {});
  };

  const optionId = (index: number) => `${listId}-${index}`;
  const name = model ? (model.name ?? model.id) : null;
  const health = model?.health ?? "unknown";

  let index = -1;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="pia-picker pia-picker--model"
            aria-label={
              name ? l10n.t("Model: {0}. {1}", name, healthLabel(health)) : l10n.t("Choose a model (none selected)")
            }
            title={name ? `${model?.provider}/${model?.id}\n${healthLabel(health)}` : undefined}
          >
            {model && <span className="pia-health" data-health={health} aria-hidden="true" />}
            <span className="pia-picker__label">{name ?? l10n.t("Choose a model")}</span>
            <Codicon name="chevron-down" className="pia-picker__chevron" />
          </Button>
        }
      />
      <Popover.Popup side="top" align="start" className="pia-model-picker" initialFocus={input}>
        <TextInput
          ref={input}
          className="pia-model-picker__search"
          placeholder={l10n.t("Search models")}
          aria-label={l10n.t("Search models")}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          {...(flat.length > 0 ? { "aria-activedescendant": optionId(activeIndex) } : {})}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onCompositionStart={guard.onCompositionStart}
          onCompositionEnd={guard.onCompositionEnd}
          onKeyDown={(event) => {
            if (guard.isComposing(event)) {
              if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
              return;
            }
            if (matchesChord(event, "arrowdown", platform)) {
              event.preventDefault();
              setActive((activeIndex + 1) % Math.max(1, flat.length));
            } else if (matchesChord(event, "arrowup", platform)) {
              event.preventDefault();
              setActive((activeIndex - 1 + flat.length) % Math.max(1, flat.length));
            } else if (matchesChord(event, "enter", platform)) {
              event.preventDefault();
              choose(flat[activeIndex]);
            }
          }}
        />
        <div id={listId} role="listbox" aria-label={l10n.t("Models")} className="pia-model-picker__list">
          {groups.map((group) => (
            // biome-ignore lint/a11y/useSemanticElements: an ARIA group inside a listbox
            <div key={group.provider} role="group" aria-label={group.provider} className="pia-model-picker__group">
              <div className="pia-model-picker__provider" aria-hidden="true">
                {group.provider}
              </div>
              {group.models.map((option) => {
                index++;
                const i = index;
                return (
                  <ModelOption
                    key={keyOf(option)}
                    model={option}
                    active={i === activeIndex}
                    id={optionId(i)}
                    onHover={() => setActive(i)}
                    onChoose={() => choose(option)}
                  />
                );
              })}
            </div>
          ))}
        </div>
        <div className="pia-model-picker__status" role="status">
          {list.status === "loading" && list.models.length === 0 && <Spinner label={l10n.t("Loading models")} />}
          {list.status === "error" && (
            <>
              <span>{l10n.t("Could not load the models.")}</span>
              <Button size="sm" variant="ghost" onClick={load}>
                {l10n.t("Retry")}
              </Button>
            </>
          )}
          {list.status === "ready" && flat.length === 0 && (
            <span>{filter ? l10n.t("No models match.") : l10n.t("No models are configured.")}</span>
          )}
        </div>
      </Popover.Popup>
    </Popover.Root>
  );
}
