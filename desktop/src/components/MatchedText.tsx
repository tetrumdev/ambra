import { Fragment } from "react";
import { filterTerms, startsWord, fold } from "../utils/trackFilter";

/** Text with the words a search found in it picked out. */
export function MatchedText({ text, query }: { text: string; query: string }) {
  const terms = filterTerms(query);
  return text.split(/(\s+)/).map((word, index) => terms.some(term => startsWord(fold(word), term))
    ? <mark key={index}>{word}</mark> : <Fragment key={index}>{word}</Fragment>);
}
