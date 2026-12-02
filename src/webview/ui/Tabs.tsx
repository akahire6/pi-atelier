import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import type { ComponentProps } from "react";
import { mergeClassName } from "./cx";
import "./collapsible.css";

function TabsList({ className, ...rest }: ComponentProps<typeof BaseTabs.List>) {
  return <BaseTabs.List className={mergeClassName("pia-tabs__list", className)} {...rest} />;
}

function TabsTab({ className, ...rest }: ComponentProps<typeof BaseTabs.Tab>) {
  return <BaseTabs.Tab className={mergeClassName("pia-tabs__tab", className)} {...rest} />;
}

function TabsPanel({ className, ...rest }: ComponentProps<typeof BaseTabs.Panel>) {
  return <BaseTabs.Panel className={mergeClassName("pia-tabs__panel", className)} {...rest} />;
}

/**
 * Tabs with arrow-key navigation (for example a tool card's "Rendered / Arguments / Result" views).
 *
 *   <Tabs.Root defaultValue="rendered">
 *     <Tabs.List aria-label={l10n.t("View")}>
 *       <Tabs.Tab value="rendered">{l10n.t("Rendered")}</Tabs.Tab>
 *       <Tabs.Tab value="args">{l10n.t("Arguments")}</Tabs.Tab>
 *     </Tabs.List>
 *     <Tabs.Panel value="rendered">…</Tabs.Panel>
 *     <Tabs.Panel value="args">…</Tabs.Panel>
 *   </Tabs.Root>
 */
export const Tabs = {
  Root: BaseTabs.Root,
  List: TabsList,
  Tab: TabsTab,
  Panel: TabsPanel,
};
