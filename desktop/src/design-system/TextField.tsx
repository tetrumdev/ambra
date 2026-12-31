import type { ComponentPropsWithRef } from "react";

/** A place to type, without the browser's own suggestions, corrections and squiggles. `title`
    is for naming something: the name is typed as the heading it will become. */
export function TextField({ title = false, className, ...props }: Omit<ComponentPropsWithRef<"input">, "title"> & { title?: boolean }) {
  return <input spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" {...props}
    className={`uiField${title ? " uiTitleField" : ""}${className ? ` ${className}` : ""}`} />;
}
