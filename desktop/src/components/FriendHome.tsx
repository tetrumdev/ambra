import { useSyncExternalStore, type RefCallback } from "react";
import { coreView, subscribeCore } from "../api/core";
import { useAudioSettings } from "../hooks/AudioSettingsContext";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import type { Track } from "../types/music";
import { allowHost, listenAlong, stopListening } from "../utils/listenAlong";
import { TrackArtwork } from "./TrackArtwork";
import { SettingRow, Toggle } from "./settings/SettingsControls";
import "./FriendHome.css";

/** Home on a friend's device: whose music this is, joining and leaving it, and what the host may do here. */
export function FriendHome({ track, registerScrollElement }: { track: Track | undefined; registerScrollElement: RefCallback<HTMLDivElement> }) {
  const along = useSyncExternalStore(subscribeCore, coreView)?.listeningAlong;
  const audio = useAudioSettings();
  const { setSharedPlayback } = useClientConnection();
  return <div className="libraryView homeView smoothScroll" ref={registerScrollElement}>
    <header className="homeHeader"><h1 className="libraryTitle uiPageTitle">{along?.host ?? "Listen along"}</h1></header>
    {along && <>
      <section className="friendNow" aria-label="Now playing">
        {track && <div className="friendNowCover"><TrackArtwork track={track} alt="" draggable={false} /></div>}
        <div className="friendNowText">
          {track ? <><h2 className="uiSectionTitle">{track.name}</h2><p>{track.artist}</p></> : <h2 className="uiSectionTitle">Nothing playing</h2>}
          <p role="status">{along.listening ? along.hostPlaying ? "Playing here too" : "Paused. It plays here once they press play."
            : along.hostPlaying ? "Playing now" : "Paused"}</p>
          {along.listening
            ? <button type="button" className="uiButton" onClick={() => void stopListening()}>Stop listening</button>
            : <button type="button" className="uiButton uiButtonPrimary" onClick={() => void listenAlong(audio?.settings)}>Listen along</button>}
        </div>
      </section>
      <div className="settingsGroup friendSettings">
        <p className="settingsMuted">Search for a song and play it to add it to the queue. Everyone listening hears it.</p>
        <SettingRow label={`Let ${along.host} play here`} hint="Their music can start on this device without asking. Its volume stays yours.">
          <Toggle label={`Let ${along.host} play here`} checked={along.always} onChange={always => void allowHost(always)} />
        </SettingRow>
        <SettingRow label="Your own music" hint="Goes back to the music on this computer. Turn on Listen along in Settings, Connection, to return.">
          <button type="button" className="uiButton" onClick={() => void setSharedPlayback(false)}>Play my music</button>
        </SettingRow>
      </div>
    </>}
  </div>;
}
