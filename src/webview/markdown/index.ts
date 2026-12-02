// Lane 5's Markdown pipeline, for the transcript and for other lanes (tool cards render some results with it).
//
//   import { Markdown, CodeBlock } from "../markdown";
//   <Markdown text={block.text} streaming={!block.done} />
//   <CodeBlock code={text} lang="ts" />          // Shiki-highlighted, with a copy button (`bare` hides the header)

export { CodeBlock, type CodeBlockProps, useHighlight } from "./CodeBlock";
export { type CodeLines, type CodeToken, resolveLanguage } from "./highlight";
export {
  classifyHref,
  type FileTarget,
  fileRefOf,
  findFileRefs,
  intentFor,
  type LinkTarget,
  parseFileTarget,
} from "./links";
export { Markdown, type MarkdownProps } from "./Markdown";
