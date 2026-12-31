import type { SettingsTab } from "../components/SettingsSidebar";
import { centerInPage, onPageInput } from "./revealListItem";
import { filterTerms, textMatches } from "./trackFilter";

/** A page of Settings. `later` names settings it shows only once it is open or its server answers. */
export type SettingsPage = { id: SettingsTab; name: string; later?: string[] };

/**
 * Settings are searched as the pages show them: every page stays mounted, so there is no list of
 * settings to keep in step, and what can't be changed here isn't found.
 */
const SETTINGS = ".settingRow, .settingsOutput, .dspNumber, h2, button.uiButton, button.settingsLink, .serverDisclosureSummary";
type Setting = { element: HTMLElement; label: string; /** What else the setting says, each on its own. */ says: string[]; keywords: string; heading: string };

const ownText = (element: Element | null) => [...element?.childNodes ?? []]
  .filter(node => node.nodeType === 3).map(node => node.textContent).join("").trim();

function settingsIn(panel: HTMLElement): Setting[] {
  return [...panel.querySelectorAll<HTMLElement>(SETTINGS)].flatMap(element => {
    const row = element.matches(".settingRow");
    // A row's own buttons are part of what it says.
    if (!row && element.parentElement!.closest(".settingRow")) return [];
    const hidden = element.closest("[hidden]");
    if (hidden && hidden !== panel) return [];
    const label = row ? element.querySelector(".settingRowLabel > span")?.textContent ?? ""
      : element.matches(".settingsOutput") ? element.querySelector<HTMLInputElement>(".settingsOutputName")?.value ?? element.querySelector(".serverCardTitle strong")?.textContent ?? ""
      : element.matches(".dspNumber") ? element.querySelector("span")?.textContent ?? "" : ownText(element);
    if (!label) return [];
    const says = !row ? [] : [
      element.dataset.help,
      ...[...element.querySelectorAll(".settingRowHint, [role='radio'], .uiButton, .settingsLink, .shortcutBindingKeys")].map(part => part.textContent),
    ].filter((text): text is string => Boolean(text));
    const heading = ownText(element.closest(".settingsGroup, .dspSection")?.querySelector("h2") ?? null);
    return [{ element, label, says, keywords: element.dataset.keywords ?? "", heading }];
  });
}

/** How well a setting matches: by its name, by what it says, or by its name with its page's or group's. */
function matchRank({ label, says, keywords, heading }: Setting, terms: readonly string[], page: string) {
  if (textMatches(label, terms)) return 0;
  if (textMatches([label, ...says, keywords].join("\n"), terms)) return 1;
  return textMatches([label, heading, page].join("\n"), terms) && terms.some(term => textMatches(label, [term])) ? 2 : null;
}

const panelOf = (id: SettingsTab) => document.getElementById(`settings-panel-${id}`);

function bestSettings(page: SettingsPage, terms: readonly string[]) {
  const panel = panelOf(page.id);
  const ranked = (panel ? settingsIn(panel) : []).flatMap(setting => {
    const rank = matchRank(setting, terms, page.name);
    return rank === null ? [] : [{ setting, rank }];
  });
  const rank = Math.min(...ranked.map(match => match.rank));
  return { rank, settings: ranked.filter(match => match.rank === rank).map(match => match.setting) };
}

const later = (page: SettingsPage, terms: readonly string[]) => page.later?.filter(name => textMatches(name, terms)) ?? [];

/** A few words either side of the first one found. */
function excerpt(text: string, terms: readonly string[]) {
  const words = text.split(/\s+/);
  const at = words.findIndex(word => terms.some(term => textMatches(word, [term])));
  const from = Math.max(0, at - 3);
  const to = Math.min(words.length, from + 10);
  return `${from ? "…" : ""}${words.slice(from, to).join(" ")}${to < words.length ? "…" : ""}`;
}

/** A setting's name, and the words that matched when those aren't in it. */
function inContext({ label, says }: Setting, terms: readonly string[]) {
  if (textMatches(label, terms)) return label;
  const missing = terms.filter(term => !textMatches(label, [term]));
  const said = says.find(text => textMatches(text, missing)) ?? says.find(text => missing.some(term => textMatches(text, [term])));
  return said ? `${label}: ${excerpt(said, missing)}` : label;
}

export type SettingsResult = { page: SettingsPage; /** The setting found, unless it was the page's own name. */ context?: string; others: number };

/** The pages with a setting that matches, the closest first. */
export function searchSettings(pages: readonly SettingsPage[], query: string): SettingsResult[] {
  const terms = filterTerms(query);
  if (!terms.length) return [];
  return pages.flatMap((page): (SettingsResult & { rank: number })[] => {
    if (textMatches(page.name, terms)) return [{ page, others: 0, rank: -1 }];
    const { rank, settings } = bestSettings(page, terms);
    const found = [...new Set([...rank > 0 ? later(page, terms) : [], ...settings.map(setting => inContext(setting, terms))])];
    return found.length ? [{ page, context: found[0], others: found.length - 1, rank: later(page, terms).length ? 0 : rank }] : [];
  }).sort((a, b) => a.rank - b.rank);
}

/** How long a page is given to show the setting it was opened for. */
const REVEAL_WAIT_MS = 5000;
let stopReveal: (() => void) | undefined;

/** Scrolls to what `query` found on the page just opened and highlights it, until the listener does something else. */
export function revealSetting(page: SettingsPage, query: string) {
  stopReveal?.();
  const terms = filterTerms(query);
  const panel = panelOf(page.id);
  if (!panel || textMatches(page.name, terms)) return;
  let shown: HTMLElement[] = [];
  const reveal = (settle: boolean) => {
    if (panel.hidden || shown.length) return;
    const { rank, settings } = bestSettings(page, terms);
    // One named in `later` may still be on its way; a lesser match waits for it.
    if (!settings.length || (!settle && rank > 0 && later(page, terms).length)) return;
    watch.disconnect();
    clearTimeout(timer);
    shown = settings.map(setting => setting.element);
    for (const element of shown) {
      element.closest(".serverSettingsDisclosure:not([data-open])")?.querySelector<HTMLElement>(".serverDisclosureSummary")?.click();
      element.setAttribute("data-revealed", "true");
    }
    centerInPage(shown[0]);
  };
  const watch = new MutationObserver(() => reveal(false));
  watch.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  const timer = setTimeout(() => { reveal(true); watch.disconnect(); }, REVEAL_WAIT_MS);
  const stopListening = onPageInput(() => stopReveal?.());
  stopReveal = () => {
    stopReveal = undefined;
    stopListening();
    watch.disconnect();
    clearTimeout(timer);
    for (const element of shown) element.removeAttribute("data-revealed");
  };
  reveal(false);
}

/** The settings on an open page that match its filter; all of a group's when its heading does. */
export function filterSettings(panel: HTMLElement, terms: readonly string[]) {
  return settingsIn(panel).filter(setting => !setting.element.matches("h2")
    && (matchRank(setting, terms, "") !== null || (setting.heading !== "" && textMatches(setting.heading, terms))))
    .map(setting => setting.element);
}
