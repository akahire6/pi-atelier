import { revealHidden } from "@shared/hiddenChars";
import * as l10n from "@vscode/l10n";
import "./misc.css";

/**
 * Text with every invisible character shown as a visible label (`⟨U+202E⟩`): bidirectional controls, zero-width
 * characters, controls such as `\r`, unusual spaces. Used where the user decides on exact text (approval cards,
 * shell commands), so what runs is what they read (security audit C-1).
 */
export function RevealedText({ text }: { text: string }) {
  const parts = revealHidden(text);
  if (parts.length === 1 && parts[0]?.hidden === false) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        part.hidden ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one static string, positions are the identity
          <span key={index} className="pia-hidden-char" title={l10n.t("Invisible character {0}", part.text)}>
            {part.text}
          </span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one static string, positions are the identity
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}
