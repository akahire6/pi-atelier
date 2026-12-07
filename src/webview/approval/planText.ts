// Reading a plan-mode answer (design webview.md §8.2).

/**
 * Whether a plan-mode answer asks the user something: a question mark (`?` or `？`) in its prose. Code blocks, inline
 * code and link targets are left out, so `a?.b` or `?page=2` do not count. A guess, used only to choose how the plan
 * card looks: the reply field is there either way.
 */
export function asksUser(markdown: string): boolean {
  const prose = markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\]\([^)\s]*\)/g, "]")
    .replace(/<?\bhttps?:\/\/[^\s>]*>?/g, " ");
  return /[?？]/.test(prose);
}
