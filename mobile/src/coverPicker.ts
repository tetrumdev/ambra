import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";

/** A picked cover: Base64 JPEG or PNG for the server, and where it is on this phone, to show at once. */
export type PickedCover = { base64: string; uri: string };

/**
 * Asks for a playlist cover: from Photos, cropped square there. A build made before the photo
 * picker was added falls back to choosing an image file.
 */
export async function pickCover(): Promise<PickedCover | null> {
  let picker: typeof import("expo-image-picker") | null = null;
  try { picker = await import("expo-image-picker"); } catch { picker = null; }
  if (picker) {
    const result = await picker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsEditing: true, aspect: [1, 1], quality: 0.85, base64: true });
    const asset = result.canceled ? null : result.assets[0];
    return asset?.base64 ? { base64: asset.base64, uri: asset.uri } : null;
  }
  const result = await DocumentPicker.getDocumentAsync({ type: ["image/jpeg", "image/png"], copyToCacheDirectory: true });
  const asset = result.canceled ? null : result.assets[0];
  if (!asset) return null;
  return { base64: await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 }), uri: asset.uri };
}
