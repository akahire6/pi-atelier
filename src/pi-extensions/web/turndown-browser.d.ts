// Turndown's browser build: the same converter without its bundled DOM parser (domino, about 500 KB).
// `extract.entry.ts` only ever passes DOM nodes from linkedom, so the parser is never needed.
declare module "turndown/lib/turndown.browser.es.js" {
  import TurndownService from "turndown";
  export default TurndownService;
}
