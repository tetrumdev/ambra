/** Length of a collection, e.g. "5 hr 51 min", "42 min", "38 sec". */
export function formatTotalDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds} sec`;
  // Nearest minute, so a 5:41 song reads "6 min", not "5 min".
  const total = Math.round(seconds / 60);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} hr` : `${hours} hr ${minutes} min`;
}
