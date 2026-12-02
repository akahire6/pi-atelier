// Small presentational pieces shared by the tabs. Native form controls styled with the `--pia-*` tokens
// (settings.css): the UI kit has buttons, badges and banners but no checkbox, select or radio.

import * as l10n from "@vscode/l10n";
import { type ReactNode, useId, useState } from "react";
import { Button, TextInput } from "../ui";

export function Section({
  title,
  description,
  actions,
  children,
  id,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  id?: string;
}) {
  const headingId = useId();
  return (
    <section className="pia-settings__section" aria-labelledby={headingId} {...(id ? { id } : {})}>
      <div className="pia-settings__section-head">
        <h2 id={headingId} className="pia-settings__section-title">
          {title}
        </h2>
        {actions && <div className="pia-settings__section-actions">{actions}</div>}
      </div>
      {description && <p className="pia-settings__section-desc pia-prose">{description}</p>}
      {children}
    </section>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  description,
  disabled,
}: {
  checked: boolean;
  onChange(checked: boolean): void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  const descId = useId();
  return (
    <label className="pia-settings__check" data-disabled={disabled ? "" : undefined}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
        {...(description ? { "aria-describedby": descId } : {})}
      />
      <span className="pia-settings__check-text">
        <span>{label}</span>
        {description && (
          <span id={descId} className="pia-settings__hint pia-prose">
            {description}
          </span>
        )}
      </span>
    </label>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange(value: T): void;
  /** Accessible name (visible labels go next to it). */
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <select
      className={className ? `pia-settings__select ${className}` : "pia-settings__select"}
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value as T)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/**
 * A key entry: a password field and a Save button. The field never shows a stored key (the webview never has it);
 * it is emptied once the key was accepted.
 */
export function SecretField({
  label,
  placeholder,
  saveLabel,
  busy,
  disabled,
  onSave,
}: {
  label: string;
  placeholder?: string;
  saveLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  onSave(value: string): Promise<boolean>;
}) {
  const [value, setValue] = useState("");
  const submit = async () => {
    if (value.trim() === "") return;
    if (await onSave(value.trim())) setValue("");
  };
  return (
    <form
      className="pia-settings__inline-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <TextInput
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        placeholder={placeholder ?? label}
        value={value}
        disabled={disabled}
        onChange={(event) => setValue(event.currentTarget.value)}
      />
      <Button type="submit" size="sm" busy={busy} disabled={disabled || busy || value.trim() === ""}>
        {saveLabel ?? l10n.t("Save key")}
      </Button>
    </form>
  );
}

/** A labelled value in a definition-like grid. */
export function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="pia-settings__fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="pia-mono pia-settings__mono" {...(title ? { title } : {})}>
      {children}
    </span>
  );
}

/** The base name of a path (for messages; the full path is shown elsewhere). */
export function basename(file: string): string {
  return file.split(/[\\/]/).filter(Boolean).at(-1) ?? file;
}
