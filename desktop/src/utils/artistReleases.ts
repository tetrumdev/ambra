import type { CatalogAlbum } from "../api/server";

export function artistReleaseSections(albums: CatalogAlbum[]) {
  const sections = ["Albums", "EPs & singles", "Live", "Other releases"].map(title => ({ title, albums: [] as CatalogAlbum[] }));
  for (const album of new Map(albums.map(album => [album.id, album])).values()) {
    const type = album.releaseType?.toLowerCase().replace(/[\s_-]/g, "") ?? "album";
    const index = ["ep", "single", "epsingle", "epsandsingles"].includes(type) ? 1 : type === "live" ? 2 : type === "album" ? 0 : 3;
    sections[index].albums.push(album);
  }
  for (const section of sections) section.albums.sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title));
  return sections.filter(section => section.albums.length);
}
