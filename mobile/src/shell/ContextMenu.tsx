import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Artwork } from "../Artwork";
import type { Track } from "../client";
import { Icon, type IconName } from "../Icons";
import { Sheet } from "../Sheet";
import { colors, fonts, haptic, space, textSize } from "../theme";
import { PRESS_DELAY_MS, type Anchor, type Frame } from "../Touchable";

export type MenuAction = { label: string; icon: IconName; destructive?: boolean; disabled?: boolean; run: () => void; section?: boolean };
export type MenuRequest = {
  /** Where the finger was; the menu grows out of that point. Centered when missing. */
  anchor?: Anchor;
  /** A row lifted above the dimmed screen, with the menu beside it (a held song). */
  lifted?: { frame: Frame; node: ReactNode };
  track?: Track;
  title?: string;
  subtitle?: string;
  actions: MenuAction[];
};

let current: (MenuRequest & { id: number }) | null = null;
const listeners = new Set<() => void>();
const publish = (next: typeof current) => { current = next; for (const listener of listeners) listener(); };
let dismiss: (() => void) | null = null;

/** Opens a menu sheet over everything (one at a time). */
export function openMenu(request: MenuRequest) {
  if (!request.actions.length) return;
  publish({ ...request, id: Date.now() });
}
/** Closes the open menu, as when a held row starts being dragged. */
export function closeMenu() { dismiss?.(); }
export const menuOpen = () => current !== null;
export function subscribeMenu(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

export function ContextMenuHost() {
  const request = useSyncExternalStore(subscribeMenu, () => current);
  if (!request) return null;
  return <MenuSheet key={request.id} request={request} onClosed={() => { if (current?.id === request.id) publish(null); }} />;
}

/**
 * A song's or collection's options, as a sheet from the bottom like the output picker: what it
 * is at the top, then its options as full-width rows in their groups. A long menu scrolls.
 */
function MenuSheet({ request, onClosed }: { request: MenuRequest; onClosed: () => void }) {
  const { track } = request;
  const title = track?.name ?? request.title;
  const subtitle = track ? [track.artist, track.album].filter(Boolean).join("  ·  ") : request.subtitle;
  return (
    <Sheet label={title ? `Options for ${title}` : "Options"} onClose={onClosed} grip={(title || request.lifted) ? <View style={styles.heading}>
      {track ? <Artwork track={track} size={56} /> : null}
      {title ? <View style={styles.headingText}>
        <Text numberOfLines={2} style={styles.title}>{title.replace(/\s+/g, " ")}</Text>
        {subtitle ? <Text numberOfLines={1} style={styles.subtitle}>{subtitle}</Text> : null}
      </View> : <View style={styles.headingText}>{request.lifted?.node}</View>}
    </View> : undefined}>
      {close => <MenuOptions actions={request.actions} close={close} />}
    </Sheet>
  );
}

/** Options that keep the song somewhere: shown as their own row of tiles. */
const keeping: IconName[] = ["add", "playlistAdd", "download", "duplicate"];

/**
 * The menu in blocks, as Qobuz's: its first group (playing) as a row of tiles, then the ways to
 * keep it as smaller tiles, then the rest in a rounded card, with anything destructive last.
 */
function blocks(actions: MenuAction[]) {
  const groups: MenuAction[][] = [];
  for (const action of actions) {
    if (action.section || !groups.length) groups.push([]);
    groups[groups.length - 1].push(action);
  }
  const [first, ...rest] = groups;
  const later = rest.flat();
  const keep = later.filter(action => !action.destructive && keeping.includes(action.icon));
  const out: { kind: "tiles" | "card"; actions: MenuAction[] }[] = [];
  // A menu of one group (a playlist's, say) stays a list; tiles are for the quick choices up top.
  if (rest.length && first.length >= 2 && first.length <= 4) out.push({ kind: "tiles", actions: first });
  else out.push({ kind: "card", actions: first });
  if (keep.length >= 2) out.push({ kind: "tiles", actions: keep });
  const other = later.filter(action => !action.destructive && !(keep.length >= 2 && keep.includes(action)));
  if (other.length) out.push({ kind: "card", actions: other });
  const destructive = later.filter(action => action.destructive);
  if (destructive.length) out.push({ kind: "card", actions: destructive });
  return out;
}

function MenuOptions({ actions, close }: { actions: MenuAction[]; close: () => void }) {
  useEffect(() => {
    dismiss = () => close();
    return () => { dismiss = null; };
  }, [close]);
  // The choice runs as the sheet falls, so its result (a sheet, a page) arrives right after.
  const choose = (action: MenuAction) => { close(); setTimeout(action.run, 90); };
  return (
    <ScrollView style={styles.options} contentContainerStyle={styles.blocks} scrollsToTop={false} bounces={false} showsVerticalScrollIndicator={false}>
      {blocks(actions).map((block, index) => block.kind === "tiles"
        ? <View key={index} style={styles.tiles}>{block.actions.map((action, at) => <MenuTile key={action.label} action={action} wide={at === block.actions.length - 1 && block.actions.length % 2 === 1} onPress={() => choose(action)} />)}</View>
        : <View key={index} style={styles.card}>{block.actions.map((action, at) => <MenuItem key={action.label} action={action} rule={at > 0} onPress={() => choose(action)} />)}</View>)}
    </ScrollView>
  );
}

/** A block in a two-column grid: its icon, then its name, for the choices people reach for most. */
function MenuTile({ action, wide, onPress }: { action: MenuAction; wide: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      unstable_pressDelay={PRESS_DELAY_MS}
      onPressIn={() => haptic.tick()}
      onPress={onPress}
      style={({ pressed }) => [styles.tile, wide && styles.tileWide, pressed && styles.tilePressed, action.disabled && styles.disabled]}
    >
      <Icon name={action.icon} size={20} color={colors.text} optical />
      <Text style={styles.tileLabel} numberOfLines={1}>{action.label}</Text>
    </Pressable>
  );
}

/** A row in a card: its icon, then its name, a hairline from the one above. */
function MenuItem({ action, rule, onPress }: { action: MenuAction; rule: boolean; onPress: () => void }) {
  const tint = action.destructive ? colors.error : colors.text;
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityState={{ disabled: action.disabled }}
      disabled={action.disabled}
      // A long menu scrolls, so a press shows only once it isn't a scroll, as the app's rows do.
      unstable_pressDelay={PRESS_DELAY_MS}
      onPressIn={() => haptic.tick()}
      onPress={onPress}
      style={({ pressed }) => [styles.item, pressed && styles.pressed, action.disabled && styles.disabled]}
    >
      {rule && <View style={styles.rule} />}
      <Icon name={action.icon} size={20} color={action.destructive ? colors.error : colors.text} optical />
      <Text style={[styles.label, { color: tint }]} numberOfLines={1}>{action.label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "center", gap: space.md + 2, paddingHorizontal: 4, paddingTop: 4, paddingBottom: 14 },
  headingText: { flex: 1, gap: 3 },
  title: { color: colors.text, fontFamily: fonts.sans, fontSize: 17, fontWeight: "600" },
  subtitle: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail },
  options: { flexShrink: 1 },
  blocks: { gap: 12, paddingBottom: 4 },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  // Two to a row; an odd last one takes the whole row.
  tile: { flexBasis: "47%", flexGrow: 1, minHeight: 56, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, borderRadius: 14, borderCurve: "continuous", backgroundColor: "rgba(255, 255, 255, 0.07)" },
  tileWide: { flexBasis: "100%" },
  tilePressed: { backgroundColor: "rgba(255, 255, 255, 0.13)", transform: [{ scale: 0.96 }] },
  tileLabel: { flex: 1, color: colors.text, fontFamily: fonts.sans, fontSize: 15, fontWeight: "500" },
  card: { borderRadius: 14, borderCurve: "continuous", overflow: "hidden", backgroundColor: "rgba(255, 255, 255, 0.07)" },
  // Icon and name sit where the tiles' do, so every block lines up down the sheet.
  item: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 50, paddingHorizontal: 14 },
  // From the name's edge, as iOS insets a grouped list's separators.
  rule: { position: "absolute", top: 0, left: 46, right: 0, height: StyleSheet.hairlineWidth, backgroundColor: "rgba(255, 255, 255, 0.1)" },
  pressed: { backgroundColor: "rgba(255, 255, 255, 0.08)" },
  disabled: { opacity: 0.4 },
  label: { flex: 1, fontFamily: fonts.sans, fontSize: 15, fontWeight: "500" },
});
