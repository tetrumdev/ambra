/**
 * Hover belongs to the pointer. While the keyboard is in use the pointer is hidden
 * (`data-keyboard-nav` on the root, src/utils/keyboardNav.ts), so every `:hover` rule in the
 * app's CSS stops applying and a copy takes its place for whatever the keyboard is on: the
 * focused control, the list item holding the keyboard cursor, and anything containing either,
 * just as hover applies to an element and its ancestors. Done at build time so each stylesheet
 * keeps writing plain `:hover` and the keyboard look can't drift from it.
 *
 * A copy looks inside the hovered element with `:has()` only when the element it styles has a class,
 * id or attribute. Chrome keeps one list of the elements that any `:has()` rule styles and restyles all
 * of them under each element whose `:has()` state changes, so a copy of `.sortButton:hover span` made
 * every focus change in the lyrics restyle each lyric's letters. The hovered element in such a rule
 * should be a control, which can't hold the focus, the list cursor or a popup; when it is a container
 * (a row, a card), give the styled child a class.
 *
 * While a mouse button is held (`data-pointer-held`, src/utils/keyboardNav.ts) hover stays only on
 * the pressed control and what contains it, as in native controls: WebKit otherwise leaves `:hover`
 * on everything the pointer crosses until the press ends.
 *
 * While a song menu is open (`data-song-menu-open`, src/components/TrackMenuBackdrop.tsx) hover stays only
 * inside it: a click anywhere else just closes the menu.
 */

type Rule = {
  selectors: string[];
  source?: { input?: { file?: string } };
  cloneAfter: (overrides: { selectors: string[] }) => unknown;
};
type Root = { walkRules: (callback: (rule: Rule) => void) => void };

const POINTER = ":not([data-keyboard-nav])";
const KEYBOARD = "[data-keyboard-nav]";
const KEYBOARD_HOVER = ":is(:focus-visible, [data-nav-cursor], :has(:focus-visible, [data-nav-cursor]))";
// `:has()` can't hold another `:has()`.
const KEYBOARD_HOVER_IN_HAS = ":is(:focus-visible, [data-nav-cursor])";
const UNLESS_HELD_ELSEWHERE = ":where(:not(:root[data-pointer-held] *), :active)";
const UNLESS_MENU_ELSEWHERE = ":where(:not(:root[data-song-menu-open] *), #trackMenuBackdrop *, .menuFlyout *)";

/** Limits a selector to one input mode without changing its specificity. */
function onlyWhen(selector: string, state: string) {
  const root = selector.match(/^\s*(:root|html)(?![\w-])/);
  if (root) return selector.replace(root[0], `${root[0]}:where(${state})`);
  return `:where(:root${state}) ${selector}`;
}

/** The selector's last compound: the element it styles. */
function subjectOf(selector: string) {
  let depth = 0;
  for (let index = selector.length - 1; index >= 0; index--) {
    const char = selector[index];
    if (char === ")" || char === "]") depth++;
    else if (char === "(" || char === "[") depth--;
    else if (!depth && /[\s>+~]/.test(char)) return selector.slice(index + 1);
  }
  return selector;
}

/** Whether the selector styles something inside the hovered element by its type alone (`.button:hover img`). */
function stylesChildByType(selector: string) {
  const subject = subjectOf(selector.trim());
  return !subject.includes(":hover") && !/[.#[]|:(is|where)\(/.test(subject);
}

/** Keeps hover styles on an item while its popup is expanded, including its ancestors. */
function popupSelector(selector: string, pointer = false) {
  const plain = stylesChildByType(selector);
  const hover = pointer ? `:hover${UNLESS_HELD_ELSEWHERE}${UNLESS_MENU_ELSEWHERE}` : ":hover";
  let result = "";
  const functions: string[] = [];
  for (let index = 0; index < selector.length; index++) {
    if (selector.startsWith(":hover", index) && !/[\w-]/.test(selector[index + 6] ?? "")) {
      result += plain || functions.includes("has")
        ? `:is(${hover}, :where([aria-expanded="true"]))`
        : `:is(${hover}, :where([aria-expanded="true"]), :where(:has([aria-expanded="true"])))`;
      index += 5;
      continue;
    }
    const char = selector[index];
    if (char === "(") functions.push(result.match(/:([\w-]+)$/)?.[1] ?? "");
    else if (char === ")") functions.pop();
    result += char;
  }
  return result;
}

/** The selector with each `:hover` matching what the keyboard is on instead. */
function keyboardSelector(selector: string) {
  const plain = stylesChildByType(selector);
  let result = "";
  const functions: string[] = [];
  for (let index = 0; index < selector.length; index++) {
    if (selector.startsWith(":hover", index) && !/[\w-]/.test(selector[index + 6] ?? "")) {
      result += plain || functions.includes("has") ? KEYBOARD_HOVER_IN_HAS : KEYBOARD_HOVER;
      index += 5;
      continue;
    }
    const char = selector[index];
    if (char === "(") functions.push(result.match(/:([\w-]+)$/)?.[1] ?? "");
    else if (char === ")") functions.pop();
    result += char;
  }
  return result;
}

export function keyboardHover() {
  return {
    postcssPlugin: "ambra-keyboard-hover",
    OnceExit(root: Root) {
      root.walkRules(rule => {
        if (rule.source?.input?.file?.includes("node_modules")) return;
        const hovers = rule.selectors.filter(selector => selector.includes(":hover"));
        if (!hovers.length) return;
        // In a rule of its own: a selector the engine rejects would drop the whole rule.
        rule.cloneAfter({ selectors: hovers.map(selector => onlyWhen(keyboardSelector(popupSelector(selector)), KEYBOARD)) });
        rule.selectors = rule.selectors.map(selector => selector.includes(":hover") ? onlyWhen(popupSelector(selector, true), POINTER) : selector);
      });
    },
  };
}
