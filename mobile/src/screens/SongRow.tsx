import { memo } from "react";
import type { Track } from "../../../desktop/src/types/music";
import { ReorderRow, type RowReorder } from "../reorder";
import type { Swipes } from "../shell/SwipeRow";
import type { Frame } from "../Touchable";
import { TrackRow, type Bound } from "../TrackRow";

/**
 * One song in a list, redrawn only when something about it changes: playing a song redraws two
 * rows, not every row in a long list, and typing in a search redraws none.
 */
export const SongRow = memo(function SongRow({ track, index, active, playing, bound, bind, detail, revealed, reorder, drag, onPress, onMenu, swipes }: {
  track: Track; index: number; active: boolean; playing: boolean; bound?: Bound; bind?: string; detail?: string; revealed?: boolean; reorder: RowReorder; drag: boolean;
  onPress: (index: number) => void; onMenu: (index: number, frame: Frame) => void;
  swipes: (index: number) => Swipes;
}) {
  return <ReorderRow index={index} reorder={reorder} drag={drag} onHold={onMenu}>
    <TrackRow track={track} index={index} active={active} playing={playing} bound={bound} bind={bind} detail={detail} revealed={revealed} onPress={onPress} onMenu={onMenu} swipes={() => swipes(index)} />
  </ReorderRow>;
});
