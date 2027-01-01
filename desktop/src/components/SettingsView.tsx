import { TextField } from "../design-system/TextField";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import { applyLoudnessTarget, useStages } from "../hooks/useStages";
import { useEffect, useState, type RefCallback, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { useAudioSettings } from "../hooks/AudioSettingsContext";
import { automaticUpdateChecks, checkForUpdate, installUpdate, setAutomaticUpdateChecks, updatesSupported, useAppUpdate, useInterfaceState } from "../hooks/useAppUpdate";
import { enabledOutputsFirst, MAX_OUTPUT_LATENCY_MS, MAX_TARGET_LUFS, MIN_TARGET_LUFS, type AudioSettings, type DspPreset, type NormalizationMode, type OutputSettings } from "../utils/audioSettings";
import { ANIMATION_FPS_OPTIONS } from "../utils/frameRate";
import { MAX_LYRICS_OFFSET_MS, qualityIndicators, qualityPlacements, showsQuality, type AppPreferences, type Theme } from "../utils/preferences";
import { setVocalTiming, vocalTimingStatus, type StreamingProvider, type VocalTimingStatus } from "../api/server";
import { useProviders } from "../hooks/useServiceAvailability";
import { can } from "../utils/providers";
import type { SettingsTab } from "./SettingsSidebar";
import { ServiceSettings } from "./ServiceSettings";
import { DspPanel } from "./settings/DspPanel";
import { Dropdown } from "../design-system/Dropdown";
import { LocalSettings } from "./settings/LocalSettings";
import { acceptsNumber, Segmented, SettingRow, Toggle } from "./settings/SettingsControls";
import "./SettingsView.css";
import { LocalServerSettings } from "./settings/LocalServerSettings";
import { useManagedServer } from "./settings/ManagedServer";
import { ServerDevicesPage } from "./settings/ServerDeviceSettings";
import { ServerConfigurationPage } from "./settings/ServerNetworkSettings";
import { ServerSettings } from "./settings/ServerSettings";
import { KeyboardSettings } from "./settings/KeyboardSettings";
import { invokeOn, useEndpoints, type RemoteEndpoint } from "../utils/playbackTarget";
import { coreCommand, coreView, subscribeCore } from "../api/core";
import { isFriend, serverConnection } from "../api/serverConnection";
import { preferredService, setPreferredService, subscribePreferredService, type PreferredService } from "../utils/servicePreference";

/**
 * The server's optional vocal model, which hears where each line's singing ends and lines the
 * lyrics up with the isolated vocals. It downloads once (about 30 MB) and runs on the server.
 */
function VocalTimingSetting() {
  const [status, setStatus] = useState<VocalTimingStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshInterval = status?.model.state === "downloading" || status?.pending ? 2_000 : 10_000;
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const value = await vocalTimingStatus();
        if (!cancelled) { setStatus(value); setLoadError(null); }
      } catch (reason) {
        if (!cancelled) setLoadError(String(reason instanceof Error ? reason.message : reason));
      } finally {
        if (!cancelled) timer = setTimeout(load, refreshInterval);
      }
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [busy, refreshInterval]);
  const model = status?.model;
  const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;
  const hint = updateError ?? loadError
    ?? (model?.state === "downloading" ? `Downloading the vocal model, ${megabytes(model.received)} of ${megabytes(model.total)}`
      : model?.state === "failed" ? model.error
        : model?.state === "ready" && status?.pending ? `Analyzing ${status.pending} ${status.pending === 1 ? "song" : "songs"}`
          : undefined);
  return <SettingRow label="Precise lyric timing" hint={hint}
    help={`Your server listens for the vocals in each song, so lyrics end with the singing and line up to within a few hundredths of a second. Downloads a ${status ? megabytes(status.modelBytes) : "30 MB"} model to the server. Songs are analyzed as they play or come up in the queue; slower servers take longer, and each song is analyzed once.`}>
    <Toggle label="Precise lyric timing" checked={Boolean(status?.enabled)} disabled={!status || busy}
      onChange={enabled => {
        setBusy(true);
        setUpdateError(null);
        setVocalTiming(enabled).then(setStatus, reason => setUpdateError(String(reason instanceof Error ? reason.message : reason)))
          .finally(() => setBusy(false));
      }} />
  </SettingRow>;
}

/** Which service's copy is shown when several have a song or album in the same quality. */
function PreferredServiceSetting() {
  const service = useSyncExternalStore(subscribePreferredService, preferredService);
  const options: { value: PreferredService; label: string }[] = [
    { value: "off", label: "Off" },
    ...useProviders().filter(provider => can(provider, "search")).map(({ id, name }) => ({ value: id, label: name })),
  ];
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Search</h2>
    <SettingRow label="Preferred service" help="Shown when several services have a song or album in the same quality. Songs and their albums always come from the same service.">
      <Segmented label="Preferred service" value={service} options={options} onChange={setPreferredService} />
    </SettingRow>
  </div>;
}

/** Whether the server's core is playing on this output of this computer, or of `endpointId`. */
function usePlayingOn() {
  const shared = useClientConnection().sharedPlayback;
  const sharedCore = useSyncExternalStore(subscribeCore, coreView);
  const core = shared ? sharedCore : null;
  // A synced group plays on every one of its outputs.
  const outputs = core ? core.outputs ?? (core.output ? [core.output] : []) : [];
  return { core, playingOn: (endpointId: string, deviceId: string) => outputs.some(output => output.endpointId === endpointId && output.deviceId === deviceId) };
}

type SettingsPreferences = Pick<AppPreferences["ui"],
  "theme" | "showAudioQuality" | "qualityIndicator" | "bigscreenQualityIndicator" | "hideBigscreenControls" | "playbackBarStyle" | "librarySidebarStyle" | "reduceMotion" | "simplifiedAnimations" | "animateSwirl" | "lyricMotion" | "maxAnimationFps"
  | "autoSyncLyrics" | "lyricsOffsetMs" | "servicePlaylistVisibility" | "libraryStatsPlaylists" | "shortcuts"
>;

type SettingsViewProps = {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  preferences: SettingsPreferences;
  onPreferencesChange: (patch: Partial<SettingsPreferences>) => void;
  onServicePlaylistVisibilityChange: (provider: StreamingProvider, visible: boolean) => void;
  onRescanLocalMusic: () => Promise<number>;
  onServiceConnected: () => void;
  registerScrollElement: RefCallback<HTMLDivElement>;
};

const DESKTOP_ONLY = "Desktop app only";
const ANIMATION_LEVELS = ["Reduced", "Simplified", "Default"];

export function SettingsView({
  tab, onTabChange: setTab, preferences, onPreferencesChange, onServicePlaylistVisibilityChange,
  onRescanLocalMusic, onServiceConnected, registerScrollElement,
}: SettingsViewProps) {
  const {
    theme, showAudioQuality, qualityIndicator, bigscreenQualityIndicator, hideBigscreenControls, playbackBarStyle, librarySidebarStyle, reduceMotion, simplifiedAnimations, animateSwirl, lyricMotion, maxAnimationFps,
    autoSyncLyrics, lyricsOffsetMs, servicePlaylistVisibility, libraryStatsPlaylists, shortcuts,
  } = preferences;
  const animationLevel = reduceMotion ? 0 : simplifiedAnimations ? 1 : 2;
  const audio = useAudioSettings()!;
  const { connected, sharedPlayback } = useClientConnection();
  // Following a server, the target loudness is the playing stage's.
  const { activeStage, save: saveStages } = useStages(sharedPlayback && !isFriend());
  const playlistProviders = useProviders().filter(provider => can(provider, "playlists"));
  const managed = useManagedServer(["services", "server", "devices", "configuration"].includes(tab));
  const openConnection = () => setTab("server");
  const targetLufs = activeStage?.targetLufs ?? audio.settings.normalizationTargetLufs;
  const [presetId, setPresetId] = useState<string | null>(null);
  const setNormalization = (normalization: NormalizationMode) => void audio.update(current => ({ ...current, normalization }));

  return <div className="settingsView" role="region" aria-label="Settings" ref={registerScrollElement}>
    {audio.error && <p className="settingsError" role="alert">{audio.error}</p>}

    <section id="settings-panel-general" role="region" aria-labelledby="settings-tab-general" hidden={tab !== "general"}>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">General</h1></header>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Sound</h2>
        <SettingRow label="Volume normalization" keywords="ReplayGain leveling" hint={audio.native ? undefined : DESKTOP_ONLY}
          help="Evens out loudness between songs with one fixed gain per song or album. Dynamics are untouched: nothing is compressed or limited.">
          {/* Album keeps each album's own balance, so it is where normalization starts. */}
          <Toggle label="Volume normalization" checked={audio.settings.normalization !== "off"} disabled={!audio.native || audio.loading || audio.saving}
            onChange={on => setNormalization(on ? "album" : "off")} />
        </SettingRow>
        {audio.settings.normalization !== "off" && <SettingRow label="Normalize by" help="Album keeps each album's own balance, so quiet tracks stay quiet. Song brings every song to the same loudness.">
          <Segmented label="Normalize by" value={audio.settings.normalization} disabled={audio.saving} onChange={setNormalization}
            options={[{ value: "album", label: "Album" }, { value: "track", label: "Song" }]} />
        </SettingRow>}
        {audio.settings.normalization !== "off" && <SettingRow label="Target loudness" help="The loudness songs are brought to. Higher is louder; quiet songs only rise as far as their peaks allow, so nothing clips.">
          <span className="settingsFieldRow settingsUnitInput">
            <TextField type="number" aria-label="Target loudness (LUFS)" min={MIN_TARGET_LUFS} max={MAX_TARGET_LUFS} step={0.1} required
              key={targetLufs} defaultValue={targetLufs} disabled={audio.saving}
              onBlur={async e => {
                const input = e.currentTarget;
                const target = input.valueAsNumber;
                const saved = targetLufs;
                if (!acceptsNumber(input)) { input.value = String(saved); return; }
                if (target === saved) return;
                if (activeStage) {
                  const stage = { ...activeStage, targetLufs: target };
                  try { await saveStages(list => list.map(other => other.id === stage.id ? stage : other)); }
                  catch { input.value = String(saved); return; }
                  // A computer too old to take it keeps its own; the volume menu names it when the stage plays.
                  await applyLoudnessTarget(stage.outputs, target, audio).catch(() => {});
                } else if (!await audio.update(current => ({ ...current, normalizationTargetLufs: target }))) input.value = String(saved);
              }} />
            <small>LUFS</small>
          </span>
        </SettingRow>}
      </div>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Library stats</h2>
        {playlistProviders.map(({ id: provider, name }) => {
          const label = `Include ${name} playlists`;
          return <SettingRow key={provider} label={label} help="Include artists and albums from these playlists in My Library.">
            <Toggle label={label} checked={libraryStatsPlaylists[provider] === true} onChange={checked => {
              onPreferencesChange({ libraryStatsPlaylists: { ...libraryStatsPlaylists, [provider]: checked } });
            }} />
          </SettingRow>;
        })}
      </div>
    </section>

    <section id="settings-panel-appearance" role="region" aria-labelledby="settings-tab-appearance" hidden={tab !== "appearance"}>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">Appearance</h1></header>
      <div className="settingsGroup">
        <SettingRow label="Theme" keywords="dark mode light mode color">
          <Dropdown<Theme> label="Theme" value={theme} onChange={theme => onPreferencesChange({ theme })}
            options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} />
        </SettingRow>
      </div>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Library</h2>
        <SettingRow label="Sidebar style" help="Full shows playlist covers in one list.">
          <Segmented label="Sidebar style" value={librarySidebarStyle} onChange={librarySidebarStyle => onPreferencesChange({ librarySidebarStyle })}
            options={[{ value: "default", label: "Minimal" }, { value: "spotify", label: "Full" }]} />
        </SettingRow>
        {playlistProviders.map(({ id: provider, name }) => {
          const label = `Show ${name} playlists`;
          return <SettingRow key={provider} label={label}>
            <Toggle label={label} checked={servicePlaylistVisibility[provider] !== false}
              onChange={visible => onServicePlaylistVisibilityChange(provider, visible)} />
          </SettingRow>;
        })}
      </div>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">Player</h2>
        <SettingRow label="Playback bar" help="Simplified hides Shuffle and Repeat in both players. In the compact bar, it puts playback and seek controls on one row. Familiar keeps them, with seek below playback.">
          <Segmented label="Playback bar" value={playbackBarStyle} onChange={playbackBarStyle => onPreferencesChange({ playbackBarStyle })}
            options={[{ value: "simple", label: "Simplified" }, { value: "familiar", label: "Familiar" }]} />
        </SettingRow>
        <SettingRow label="Quality indicator" keywords="song specs" help="Where the playback bar shows the song's format, bitrate, and signal path.">
          <Segmented label="Quality indicator" value={showAudioQuality} onChange={showAudioQuality => onPreferencesChange({ showAudioQuality })} options={qualityPlacements} />
        </SettingRow>
        {showsQuality(showAudioQuality, "compact") && <SettingRow label="Indicator in Normal View" keywords="song specs" help="Simplified is a colored light. Full writes every detail under the progress bar. Right-click the indicator to switch it too.">
          <Segmented label="Indicator in Normal View" value={qualityIndicator} onChange={qualityIndicator => onPreferencesChange({ qualityIndicator })} options={qualityIndicators} />
        </SettingRow>}
        {showsQuality(showAudioQuality, "bigscreen") && <SettingRow label="Indicator in Big Screen" keywords="song specs">
          <Segmented label="Indicator in Big Screen" value={bigscreenQualityIndicator}
            onChange={bigscreenQualityIndicator => onPreferencesChange({ bigscreenQualityIndicator })} options={qualityIndicators} />
        </SettingRow>}
        <SettingRow label="Hide playback controls in Big Screen" help="They fade out with the other controls when the pointer rests, and the progress bar lifts to the middle of the bar.">
          <Toggle label="Hide playback controls in Big Screen" checked={hideBigscreenControls} onChange={hideBigscreenControls => onPreferencesChange({ hideBigscreenControls })} />
        </SettingRow>
        <SettingRow label="Animations" keywords="reduce motion" help="Reduced makes most transitions instant. Simplified keeps shorter transitions and fewer effects. Default uses the full set of transitions and effects.">
          <Segmented label="Animations" value={ANIMATION_LEVELS[animationLevel]} options={ANIMATION_LEVELS.map(level => ({ value: level, label: level }))}
            onChange={level => onPreferencesChange({ reduceMotion: level === "Reduced", simplifiedAnimations: level === "Simplified" })} />
        </SettingRow>
        <SettingRow label="Animation frame rate" help="Caps how often lyrics and the swirl redraw. A lower cap saves power on high refresh rate displays.">
          <Segmented label="Animation frame rate" value={String(maxAnimationFps)} onChange={fps => onPreferencesChange({ maxAnimationFps: Number(fps) })}
            options={ANIMATION_FPS_OPTIONS.map(fps => ({ value: String(fps), label: fps ? `${fps}` : "Unlimited" }))} />
        </SettingRow>
        <SettingRow label="Animate swirl" help="Moves the swirl behind the player at any Animations level.">
          <Toggle label="Animate swirl" checked={animateSwirl} onChange={animateSwirl => onPreferencesChange({ animateSwirl })} />
        </SettingRow>
      </div>
    </section>

    <section id="settings-panel-lyrics" role="region" aria-labelledby="settings-tab-lyrics" hidden={tab !== "lyrics"}>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">Lyrics</h1></header>
      <div className="settingsGroup">
        <SettingRow label="Lyric motion" help="Default follows the Reduced setting in Appearance. Full always animates lyrics. Reduced keeps them still.">
          <Segmented label="Lyric motion" value={lyricMotion} onChange={lyricMotion => onPreferencesChange({ lyricMotion })}
            options={[{ value: "system", label: "Default" }, { value: "full", label: "Full" }, { value: "reduced", label: "Reduced" }]} />
        </SettingRow>
        <SettingRow label="Auto-sync lyrics" hint={audio.native ? undefined : DESKTOP_ONLY} help="Lines lyrics up with the vocals of the song playing.">
          <Toggle label="Auto-sync lyrics" checked={autoSyncLyrics} disabled={!audio.native} onChange={autoSyncLyrics => onPreferencesChange({ autoSyncLyrics })} />
        </SettingRow>
        <SettingRow label="Lyrics offset" help="For a delay in your speakers or headphones, like Bluetooth. A positive offset shows lyrics earlier, on every song.">
          <span className="settingsFieldRow settingsUnitInput">
            <TextField type="number" aria-label="Lyrics offset (milliseconds)" min={-MAX_LYRICS_OFFSET_MS} max={MAX_LYRICS_OFFSET_MS} step={10} required
              key={lyricsOffsetMs} defaultValue={lyricsOffsetMs}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
              onBlur={e => {
                const input = e.currentTarget;
                if (!acceptsNumber(input)) { input.value = String(lyricsOffsetMs); return; }
                if (input.valueAsNumber !== lyricsOffsetMs) onPreferencesChange({ lyricsOffsetMs: input.valueAsNumber });
              }} />
            <small>ms</small>
          </span>
        </SettingRow>
        {connected && !isFriend() && tab === "lyrics" && <VocalTimingSetting key={serverConnection?.server?.id} />}
      </div>
    </section>

    <section id="settings-panel-outputs" role="region" aria-labelledby="settings-tab-outputs" hidden={tab !== "outputs"}>
      <header className="settingsPageHeader">
        <h1 className="settingsTitle uiPageTitle">Outputs</h1>
        <button type="button" className="uiButton" onClick={() => void audio.refresh()} disabled={audio.loading || audio.saving}>Refresh</button>
      </header>
      <div className="settingsGroup">
        <h2 className="uiSectionLabel">{serverConnection?.clientName ?? "This computer"}</h2>
        {!audio.native && <p className="settingsMuted">Choosing devices needs the desktop app.</p>}
        {audio.loading ? <p className="settingsMuted" role="status">Loading outputs…</p> : <div className="settingsOutputs">
          {enabledOutputsFirst(audio.settings.outputs).filter(output => output.id === "" || audio.devices.some(device => device.id === output.id)).map(output => <LocalOutputCard key={output.id} output={output}
            onEditPreset={id => { setPresetId(id); setTab("dsp"); }} />)}
        </div>}
      </div>
      <RemoteOutputs active={tab === "outputs"} />
    </section>

    <section id="settings-panel-dsp" role="region" aria-labelledby="settings-tab-dsp" hidden={tab !== "dsp"}>
      <DspPanel active={tab === "dsp"} presetId={presetId} onPresetChange={setPresetId} />
    </section>

    <section id="settings-panel-services" role="region" aria-labelledby="settings-tab-services" hidden={tab !== "services"}>
      <ServiceSettings active={tab === "services"} managed={managed} onServiceConnected={onServiceConnected} onOpenConnection={openConnection} />
      <PreferredServiceSetting />
    </section>

    <section id="settings-panel-server" role="region" aria-labelledby="settings-tab-server" hidden={tab !== "server"}>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">Connection</h1></header>
      <ServerSettings active={tab === "server"}>
        <LocalServerSettings active={tab === "server"} local={managed.local} onConnected={onServiceConnected} />
      </ServerSettings>
    </section>

    <section id="settings-panel-devices" role="region" aria-labelledby="settings-tab-devices" hidden={tab !== "devices"}>
      <ServerDevicesPage active={tab === "devices"} managed={managed} onOpenConnection={openConnection} />
    </section>

    <section id="settings-panel-configuration" role="region" aria-labelledby="settings-tab-configuration" hidden={tab !== "configuration"}>
      <ServerConfigurationPage active={tab === "configuration"} managed={managed} onOpenConnection={openConnection} />
    </section>

    <section id="settings-panel-local" role="region" aria-labelledby="settings-tab-local" hidden={tab !== "local"}>
      <LocalSettings onRescanLocalMusic={onRescanLocalMusic} />
    </section>

    <section id="settings-panel-keyboard" role="region" aria-labelledby="settings-tab-keyboard" hidden={tab !== "keyboard"}>
      <KeyboardSettings overrides={shortcuts ?? {}} onChange={shortcuts => onPreferencesChange({ shortcuts })} />
    </section>

    <section id="settings-panel-about" role="region" aria-labelledby="settings-tab-about" hidden={tab !== "about"}>
      <header className="settingsPageHeader"><h1 className="settingsTitle uiPageTitle">About</h1></header>
      <UpdateSettings />
    </section>
  </div>;
}

/**
 * One output's settings, the same for an output on this computer and one on another (`on`):
 * its name, whether it shows in the player, DSP, mode, resync delay and sync latency.
 */
function OutputCard({ output, presets, on, playing, busy = false, canPlay, onPlayHere, update, onEditPreset }: {
  output: OutputSettings;
  presets: DspPreset[];
  /** The computer the output is on, when it isn't this one. */
  on?: string;
  playing: boolean;
  busy?: boolean;
  canPlay: boolean;
  onPlayHere: () => void;
  /** Resolves to false when the change wasn't made. */
  update: (change: Partial<OutputSettings>) => Promise<unknown>;
  onEditPreset?: (presetId: string) => void;
}) {
  const where = on ? ` on ${on}` : "";
  return <article className="settingsOutput" data-selected={playing || undefined}>
    <div className="settingsOutputHeader">
      <TextField className="settingsOutputName" aria-label={`Name for ${output.name}${where}`} key={output.name} defaultValue={output.name} maxLength={200}
        disabled={busy} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
        onBlur={e => { const name = e.currentTarget.value.trim(); if (name && name !== output.name) void update({ name }); else e.currentTarget.value = output.name; }} />
      {playing && <span className="settingsChip settingsChipActive">Playing</span>}
      {output.id === "" && <span className="settingsChip">Follows system</span>}
      <span className="settingsOutputSpacer" />
      {!playing && <button type="button" className="uiButton" disabled={!canPlay || busy || !output.enabled} onClick={onPlayHere}>Play here</button>}
      <label className="settingsShowInPlayer">In player
        <Toggle label={`Show ${output.name}${where} in player`} checked={output.enabled} disabled={busy} onChange={enabled => void update({ enabled })} />
      </label>
    </div>
    <SettingRow label="DSP preset" help={on ? `Presets are kept on each computer; these are ${on}'s.` : undefined}>
      {output.presetId && onEditPreset && <button type="button" className="settingsLink" onClick={() => onEditPreset(output.presetId!)}>Edit</button>}
      <Dropdown label={`DSP preset for ${output.name}${where}`} value={output.presetId ?? ""} disabled={busy}
        options={[{ value: "", label: "None" }, ...presets.map(preset => ({
          value: preset.id, label: preset.enabled ? preset.name : `${preset.name} (bypassed)`,
        }))]}
        onChange={presetId => void update({ presetId: presetId || null })} />
    </SettingRow>
    <SettingRow label="Mode" help="Shared plays alongside other apps' sounds. Exclusive takes the device for Ambra alone, and is bit-perfect when nothing changes the samples.">
      <Segmented label={`Output mode for ${output.name}${where}`} value={output.exclusiveMode ? "exclusive" : "shared"} disabled={busy}
        onChange={mode => void update({ exclusiveMode: mode === "exclusive" })}
        options={[{ value: "shared", label: "Shared" }, { value: "exclusive", label: "Exclusive" }]} />
    </SettingRow>
    <SettingRow label="Resync delay" help="Silence played before a song when you skip or the format changes, for receivers that need time to lock on to the signal.">
      <MillisecondsInput label={`Resync delay for ${output.name}${where}`} value={output.resyncDelayMs} max={10000} disabled={busy}
        onChange={resyncDelayMs => update({ resyncDelayMs })} />
    </SettingRow>
    <SettingRow label="Sync latency" help="Delay inside the device that Ambra can't measure, like Bluetooth. When outputs play in sync, this one sends its audio that much earlier.">
      <MillisecondsInput label={`Sync latency for ${output.name}${where}`} value={output.latencyMs ?? 0} max={MAX_OUTPUT_LATENCY_MS} disabled={busy}
        onChange={latencyMs => update({ latencyMs })} />
    </SettingRow>  </article>;
}

/** An output on this computer. */
function LocalOutputCard({ output, onEditPreset }: { output: OutputSettings; onEditPreset: (presetId: string) => void }) {
  const audio = useAudioSettings()!;
  const { core, playingOn } = usePlayingOn();
  const playing = core && serverConnection ? playingOn(serverConnection.clientId, output.id) : audio.settings.selectedOutputId === output.id;
  return <OutputCard output={output} presets={audio.settings.presets} playing={playing} busy={audio.saving} canPlay={audio.native}
    update={change => audio.update(current => ({ ...current, outputs: current.outputs.map(item => item.id === output.id ? { ...item, ...change } : item) }))}
    onPlayHere={() => {
      if (core && serverConnection) {
        void coreCommand("output", { output: { endpointId: serverConnection.clientId, deviceId: output.id, endpointName: serverConnection.clientName, deviceName: output.name } });
      } else void audio.update(current => ({ ...current, selectedOutputId: output.id }));
    }}
    onEditPreset={onEditPreset} />;
}

/** A whole number of milliseconds, saved when the field is left; put back when refused. */
function MillisecondsInput({ label, value, max, disabled, onChange }: { label: string; value: number; max: number; disabled?: boolean; onChange: (milliseconds: number) => Promise<unknown> }) {
  return <span className="settingsFieldRow settingsUnitInput">
    <TextField type="number" aria-label={label} min={0} max={max} step={1} required
      key={value} defaultValue={value} disabled={disabled}
      onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
      onBlur={async e => {
        const input = e.currentTarget;
        const milliseconds = input.valueAsNumber;
        if (!acceptsNumber(input)) { input.value = String(value); return; }
        if (milliseconds !== value && await onChange(milliseconds) === false) input.value = String(value);
      }} />
    <small>ms</small>  </span>;
}

function UpdateSettings() {
  const update = useAppUpdate();
  const ui = useInterfaceState();
  const [version, setVersion] = useState<string | null>(null);
  const [automatic, setAutomatic] = useState(automaticUpdateChecks);
  useEffect(() => {
    if (isTauri()) void getVersion().then(setVersion).catch(() => {});
  }, []);
  const status = !updatesSupported ? "Released desktop app only"
    : update.status === "checking" ? "Checking…"
    : ui.ready && (update.status === "idle" || update.status === "current") ? "An interface update is ready. Reopen Ambra to use it."
    : update.status === "current" ? "Up to date"
    : update.status === "available" ? `${update.version} is available`
    : update.status === "installing" ? `Updating${update.progress === null ? "…" : ` · ${Math.round(update.progress * 100)}%`}`
    : update.status === "error" ? update.message
    : null;
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">Updates</h2>
    <SettingRow label={version ? `AMBRA ${version}${ui.build ? ` · interface ${ui.build}` : ""}` : "AMBRA"} hint={status}>
      {update.status === "available"
        ? <button type="button" className="uiButton uiButtonPrimary" onClick={() => void installUpdate()}>Update and restart</button>
        : <button type="button" className="uiButton" disabled={!updatesSupported || update.status === "checking" || update.status === "installing"}
          onClick={() => void checkForUpdate()}>Check for updates</button>}
    </SettingRow>
    <SettingRow label="Check automatically" help="New versions are never installed without asking. Small interface updates apply the next time Ambra opens.">
      <Toggle label="Check for updates automatically" checked={automatic} disabled={!updatesSupported}
        onChange={next => { setAutomatic(next); setAutomaticUpdateChecks(next); }} />
    </SettingRow>
  </div>;
}

/** Outputs on the other devices using this server, set up from here as on that device. */
function RemoteOutputs({ active }: { active: boolean }) {
  const { connected, sharedPlayback } = useClientConnection();
  // A friend's outputs are set up on their own device only.
  const endpoints = useEndpoints(active && connected && sharedPlayback, true).filter(endpoint => !endpoint.friend);
  if (!endpoints.length) return null;
  return <>{endpoints.map(endpoint => <RemoteEndpointOutputs key={endpoint.id} endpoint={endpoint} />)}</>;
}

function RemoteEndpointOutputs({ endpoint }: { endpoint: RemoteEndpoint }) {
  const [presets, setPresets] = useState<AudioSettings["presets"]>([]);
  const { playingOn } = usePlayingOn();
  const [outputs, setOutputs] = useState<OutputSettings[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const on = { endpointId: endpoint.id, endpointName: endpoint.name };
  const connected = new Set(["", ...(endpoint.availableDevices ?? endpoint.devices).map(device => device.id)]);
  const load = async () => {
    try { const settings = await invokeOn<AudioSettings>(on, "native_audio_settings"); setOutputs(settings.outputs); setPresets(settings.presets); setError(null); }
    catch (reason) { setError(String(reason)); }
  };
  useEffect(() => {
    let disposed = false;
    void invokeOn<AudioSettings>(on, "native_audio_settings").then(settings => {
      if (!disposed) { setOutputs(settings.outputs); setPresets(settings.presets); setError(null); }
    }).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [endpoint]);
  // Made on that computer, which keeps its own outputs' settings; false when it refused.
  const changeOutput = async (output: OutputSettings, settings: Partial<OutputSettings>) => {
    setOutputs(current => current?.map(item => item.id === output.id ? { ...item, ...settings } : item) ?? null);
    let made = true;
    try { await invokeOn(on, "set_output_settings", { outputId: output.id, change: settings }); setError(null); }
    catch (reason) { setError(String(reason)); made = false; }
    void load();
    return made;
  };
  return <div className="settingsGroup">
    <h2 className="uiSectionLabel">{endpoint.name}</h2>
    {error && <p className="settingsError" role="alert">{error}</p>}
    {outputs === null && !error && <p className="settingsMuted" role="status">Loading outputs…</p>}
    {outputs !== null && <div className="settingsOutputs">
      {enabledOutputsFirst(outputs).filter(output => connected.has(output.id)).map(output => <OutputCard key={output.id}
        output={output} presets={presets} on={endpoint.name} playing={playingOn(endpoint.id, output.id)} canPlay
        update={change => changeOutput(output, change)}
        onPlayHere={() => {
          setError(null);
          void coreCommand("output", { output: { endpointId: endpoint.id, endpointName: endpoint.name, deviceId: output.id, deviceName: output.name } })
            .catch(reason => setError(String(reason)));
        }} />)}
    </div>}  </div>;
}
