import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import type { ComponentProps } from "react";
import { Codicon } from "./Codicon";
import { mergeClassName } from "./cx";
import "./collapsible.css";

function CollapsibleTrigger({ className, children, ...rest }: ComponentProps<typeof BaseCollapsible.Trigger>) {
  return (
    <BaseCollapsible.Trigger className={mergeClassName("pia-collapsible__trigger", className)} {...rest}>
      <Codicon name="chevron-right" className="pia-collapsible__chevron" />
      {children}
    </BaseCollapsible.Trigger>
  );
}

function CollapsiblePanel({ className, ...rest }: ComponentProps<typeof BaseCollapsible.Panel>) {
  return <BaseCollapsible.Panel className={mergeClassName("pia-collapsible__panel", className)} {...rest} />;
}

/**
 * A disclosure: a trigger button (with a chevron and `aria-expanded`) that shows or hides a panel.
 * Pair it with `useExpanded(key, defaultOpen)` so manual toggles override the density and are persisted:
 *
 *   const [open, setOpen] = useExpanded(call.id, defaultOpen);
 *   <Collapsible.Root open={open} onOpenChange={setOpen}>
 *     <Collapsible.Trigger>{header}</Collapsible.Trigger>
 *     <Collapsible.Panel>{body}</Collapsible.Panel>
 *   </Collapsible.Root>
 *
 * The panel unmounts while closed (pass `keepMounted` to keep it, or `hiddenUntilFound` so find-in-page can open it).
 */
export const Collapsible = {
  Root: BaseCollapsible.Root,
  Trigger: CollapsibleTrigger,
  Panel: CollapsiblePanel,
};
