// Pure, so mobile can share it without pulling in desktop's server API.
export function artistBiography(value: string | null | undefined): string[] {
  if (!value) return [];
  const paragraphs = value.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "").replace(/<\/?(?:p|div|br|li)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, "");
  const decoded = paragraphs.replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " })[entity] ?? entity);
  return decoded.split(/\n+/).map(paragraph => paragraph.trim()).filter(Boolean);
}
