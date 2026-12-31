import { useEffect, useState } from "react";
import { usePageFilter, useReportPageMatches } from "../hooks/usePageFilter";
import { filterSettings } from "../utils/settingsSearch";
import { textMatches } from "../utils/trackFilter";

type FilteredPage = {
  page: string;
  /** What the filter counts and keeps. */
  find: (page: HTMLElement, terms: readonly string[]) => HTMLElement[];
  /** Everything that goes unless it is, holds or is part of something kept. */
  parts: string;
};
const byText = (selector: string) => (page: HTMLElement, terms: readonly string[]) =>
  [...page.querySelectorAll<HTMLElement>(selector)].filter(element => textMatches(textOf(element), terms));
/** Its text, with a gap between its parts so that their words stay apart. */
function textOf(element: HTMLElement) {
  const walker = document.createTreeWalker(element, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: string[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? "");
  return texts.join(" ");
}

const PAGES: FilteredPage[] = [
  {
    page: ".settingsView", parts: ".settingsGroup, .settingsGroup > :not(h2), .settingRow, .settingsOutput, .dspSection, .dspGains",
    find: (page, terms) => {
      const panel = page.querySelector<HTMLElement>(":scope > section:not([hidden])");
      return panel ? filterSettings(panel, terms) : [];
    },
  },
  { page: ".homeView", parts: ".homeSection, .homeCard", find: byText(".homeCard") },
  {
    page: ".searchView", parts: ".searchContent section, #firstResult, .searchResult, .searchEntity",
    find: byText(".searchResult, .searchEntity"),
  },
  {
    page: ".listeningStats", parts: ".statsPanel, .statsHero, .statsSpotlight, .statsTopList > li, .statsAlbums > li, .statsGenres > li",
    find: byText(".statsTopList > li, .statsAlbums > li, .statsGenres > li"),
  },
];
/** Something on the page that its filter can narrow. */
export const FILTERABLE = ".columnInfo, .libraryTools, .settingsView, .homeCard, .searchResult, .searchEntity, .statsPanel li";

/**
 * Filters the pages that aren't song lists by hiding what doesn't match in place, so none of them
 * has to know about it. React never sets the attribute, and what it draws later is filtered as it comes.
 */
export function PageElementFilter({ page }: { page: HTMLElement | null }) {
  const { terms } = usePageFilter();
  const kind = terms.length && page ? PAGES.find(({ page: selector }) => page.matches(selector)) : undefined;
  const [count, setCount] = useState(0);
  useReportPageMatches(kind ? count : null);
  useEffect(() => {
    if (!page || !kind) return;
    const apply = () => {
      const kept = kind.find(page, terms);
      for (const part of page.querySelectorAll(kind.parts)) {
        part.toggleAttribute("data-filtered-out", !kept.some(element => part.contains(element) || element.contains(part)));
      }
      setCount(kept.length);
    };
    apply();
    page.toggleAttribute("data-filtering", true);
    const drawn = new MutationObserver(apply);
    drawn.observe(page, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
    return () => {
      drawn.disconnect();
      page.removeAttribute("data-filtering");
      for (const part of page.querySelectorAll("[data-filtered-out]")) part.removeAttribute("data-filtered-out");
    };
  }, [page, kind, terms]);
  return null;
}
