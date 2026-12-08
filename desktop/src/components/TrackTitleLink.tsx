import type { Track } from "../types/music";
import { albumForTrack, type BrowseEntity } from "../utils/browse";

export function TrackTitleLink({ track, onOpenEntity, className }: {
  track: Track;
  onOpenEntity: (entity: BrowseEntity) => void;
  className?: string;
}) {
  return (
    <button type="button" className={className ? `entityLink ${className}` : "entityLink"}
      data-tooltip={track.name} data-tooltip-overflow=""
      onClick={event => {
        event.stopPropagation();
        onOpenEntity({ kind: "album", album: albumForTrack(track), revealTrack: { trackId: track.globalId } });
      }}>
      {track.name}
    </button>
  );
}
