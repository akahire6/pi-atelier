// Which card body renders a tool call (design §7.3): by `ToolCallVM.kind`, with name overrides for tools whose
// kind the host could not classify. Unknown kinds and names get the generic card.

import type { ToolKind } from "@shared/protocol/common";
import type { ToolCallVM } from "@shared/protocol/viewmodel";
import { BashCard } from "./cards/BashCard";
import { CodemodeCard } from "./cards/CodemodeCard";
import { EditWriteCard } from "./cards/EditWriteCard";
import { GenericCard } from "./cards/GenericCard";
import { McpCard } from "./cards/McpCard";
import { ReadCard } from "./cards/ReadCard";
import { SearchCard } from "./cards/SearchCard";
import { WebFetchCard, WebSearchCard } from "./cards/WebCard";
import type { CardBody } from "./common";

export const CARDS_BY_KIND: Readonly<Record<ToolKind, CardBody>> = {
  read: ReadCard,
  bash: BashCard,
  edit: EditWriteCard,
  write: EditWriteCard,
  grep: SearchCard,
  find: SearchCard,
  ls: SearchCard,
  webSearch: WebSearchCard,
  webFetch: WebFetchCard,
  mcp: McpCard,
  codemode: CodemodeCard,
  toolSearch: GenericCard,
  other: GenericCard,
};

/** Tools known by name, used when the host classified them as `other`. */
export const CARDS_BY_NAME: Readonly<Record<string, CardBody>> = {
  web_search: WebSearchCard,
  web_fetch: WebFetchCard,
};

export function cardFor(call: Pick<ToolCallVM, "kind" | "name">): CardBody {
  if (call.kind !== "other" && Object.hasOwn(CARDS_BY_KIND, call.kind)) return CARDS_BY_KIND[call.kind];
  if (Object.hasOwn(CARDS_BY_NAME, call.name)) return CARDS_BY_NAME[call.name] ?? GenericCard;
  return GenericCard;
}
