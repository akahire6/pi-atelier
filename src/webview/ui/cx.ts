/** Joins class names, skipping falsy values: `cx("pia-button", busy && "is-busy", className)`. */
export function cx(...names: Array<string | false | null | undefined>): string {
  let out = "";
  for (const name of names) {
    if (name) out = out ? `${out} ${name}` : name;
  }
  return out;
}

/** Combines our base class with a Base UI `className` prop, which may be a string or a function of state. */
export function mergeClassName<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): (state: S) => string {
  return (state) => cx(base, typeof className === "function" ? className(state) : className);
}
