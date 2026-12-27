import { StatusBar } from "expo-status-bar";
import { useFonts } from "expo-font";
import { useCallback, useEffect, useState } from "react";
import { AppState, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { loadProviders } from "./src/providers";
import { Unpaired, follow, hasServerView, restore, networkStatus, serverAnswering, subscribe, subscribeReachability, wantsOffline } from "./src/client";
import { deviceOnline, subscribeDevicePath } from "./modules/ambra-network/src";
import { Pairing } from "./src/Pairing";
import { useSustained } from "../desktop/src/hooks/useSustained";
import { Player } from "./src/Player";
import { TextInputWarmup } from "./src/SearchScreen";
import { colors } from "./src/theme";
import { usePhoneOutput } from "./src/usePhoneOutput";
import { followPhoneDownloads, refreshServerDownloads, startPhoneDownloads, useDownloads } from "./src/downloads";
import { refreshLibrary, useLibraryAnswered } from "./src/library";
import { forgetState } from "./src/sharedState";
import { useOfflineSession } from "./src/offlineSession";
import { keepLastSession, restoreLastSession } from "./src/lastSession";
import { StartupSplash } from "./src/StartupSplash";
import { catchForKeyboard } from "./src/shell/keyboard";
import { serverConnectionNotice } from "./src/connectionNotices";

/**
 * The server counts as away after this long out of reach, and downloads play from the phone;
 * at once when the phone has no network at all. The phone's own player carries on through the
 * switch, so a song it is playing plays on (`offlineSession.ts`).
 */
const OFFLINE_AFTER_MS = 5_000;
const TICK_MS = 2000;
/**
 * Opened, or back in front, the connection gets this long before anything says it's down: it
 * looks connected meanwhile, as it nearly always is a moment later.
 */
const CONNECT_GRACE_MS = 8_000;
/**
 * Opened, the logo stays up to this long while the server is reached. Not reached by then, the
 * app opens on the song it last showed, its downloads playing from the phone until the server answers.
 */
const LAUNCH_CONNECT_MS = 2_500;


type Saved = { address: string | null; paired: boolean };

export default function App() {
  const [fontsLoaded, fontError] = useFonts([
    { fontFamily: "Source Serif 4", fontDefinitions: [{ path: require("../desktop/src/assets/fonts/SourceSerif4Variable-Roman.ttf") }] },
    { fontFamily: "Stack Sans Text", fontDefinitions: [{ path: require("../desktop/src/assets/fonts/StackSansText-VariableFont_wght.ttf") }] },
  ]);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [changingServer, setChangingServer] = useState(false);
  const paired = !!saved?.paired && !changingServer;
  const changeServer = useCallback(() => { setNetworkError(null); setChangingServer(true); }, []);
  usePhoneOutput(paired);
  const [unreachableSince, setUnreachableSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [cut, setCut] = useState(false);
  const [settling, setSettling] = useState(true);
  // A play or skip the server didn't answer: downloads take over at once.
  const [wanted, setWanted] = useState(false);
  const { phone } = useDownloads();
  const prolongedLoss = useSustained(paired && unreachableSince !== null);
  const [launching, setLaunching] = useState(true);
  /** The logo has waited as long as it does; what hasn't loaded comes in after it. */
  const [waited, setWaited] = useState(false);
  const libraryAnswered = useLibraryAnswered();
  const [everConnected, setEverConnected] = useState(false);
  const offline = paired && phone.size > 0 && (
    (unreachableSince !== null && (wanted || cut || now - unreachableSince >= OFFLINE_AFTER_MS))
    // Not reached while the logo was up: the remembered song plays from its download.
    || (!launching && !everConnected));
  useEffect(() => {
    const timer = setTimeout(() => { setLaunching(false); setWaited(true); }, LAUNCH_CONNECT_MS);
    void restoreLastSession();
    const stop = keepLastSession();
    // The server's session arriving ends the wait at once, ahead of the next status check.
    const arrived = subscribe(() => { if (hasServerView()) { setEverConnected(true); setLaunching(false); } });
    return () => { clearTimeout(timer); stop(); arrived(); };
  }, []);
  useOfflineSession(offline);
  useEffect(() => { void startPhoneDownloads(); }, []);
  useEffect(() => {
    let timer = setTimeout(() => setSettling(false), CONNECT_GRACE_MS);
    const state = AppState.addEventListener("change", current => {
      if (current !== "active") return;
      clearTimeout(timer);
      setSettling(true);
      timer = setTimeout(() => setSettling(false), CONNECT_GRACE_MS);
    });
    return () => { clearTimeout(timer); state.remove(); };
  }, []);
  useEffect(() => {
    if (!paired) return;
    forgetState();
    void refreshLibrary();
    void refreshServerDownloads();
    return followPhoneDownloads();
  }, [paired]);
  useEffect(() => {
    if (unreachableSince === null) return;
    let last = Date.now();
    const timer = setInterval(() => {
      const at = Date.now();
      // The timer stood still: iOS had the app asleep, which isn't time spent out of reach.
      // Woken by the lock screen's play, the connection gets its own chance to answer before
      // downloads take over; taking over released the phone's player, so play did nothing.
      if (at - last > TICK_MS * 2) setUnreachableSince(at);
      last = at;
      setNow(at);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [unreachableSince]);
  useEffect(() => {
    let disposed = false;
    // The services' names and icons with it, so the first screen shows them.
    void Promise.all([restore(), loadProviders()]).then(([value]) => { if (!disposed) setSaved(value); }).catch(error => {
      if (!disposed) { setNetworkError(String(error)); setSaved({ address: null, paired: false }); }
    });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!paired) return;
    let disposed = false;
    let away = false;
    const refresh = () => void networkStatus().then(status => {
      if (disposed) return;
      const noNetwork = !deviceOnline();
      const connected = !noNetwork && status.state.startsWith("Connected") && serverAnswering();
      setCut(noNetwork);
      setWanted(!connected && wantsOffline());
      const notice = serverConnectionNotice(status, connected, noNetwork);
      // Keep a confirmed failure visible across automatic retries, until a connection succeeds.
      if (notice !== undefined) setNetworkError(notice);
      // Back from being away: what changed meanwhile is loaded again. (Not inside the state
      // updater: the library publishing there updates other components mid-render.)
      if (connected && away) void refreshLibrary();
      away = !connected;
      if (connected) { setEverConnected(true); setLaunching(false); }
      setUnreachableSince(current => connected ? null : current ?? Date.now());
    }).catch(error => { if (!disposed) { away = true; setNetworkError(String(error)); setUnreachableSince(current => current ?? Date.now()); } });
    // Every 3 s on screen; in the background, where only the switch to downloads depends on it,
    // every 15 s, so it doesn't wake the phone for nothing.
    let timer: ReturnType<typeof setTimeout>;
    const next = () => { timer = setTimeout(() => { refresh(); next(); }, AppState.currentState === "active" ? 3000 : 15_000); };
    refresh();
    next();
    const state = AppState.addEventListener("change", current => { if (current === "active") { clearTimeout(timer); refresh(); next(); } });
    // Losing the network, or a request finding the server gone, is looked at straight away.
    const path = subscribeDevicePath(refresh);
    const reach = subscribeReachability(refresh);
    return () => { disposed = true; clearTimeout(timer); state.remove(); path(); reach(); };
  }, [paired]);

  useEffect(() => {
    if (!paired) return;
    const abort = new AbortController();
    void follow(abort.signal).catch(error => {
      if (!abort.signal.aborted && error instanceof Unpaired) setSaved(current => current && { ...current, paired: false });
    });
    return () => abort.abort();
  }, [paired]);

  return (
    <GestureHandlerRootView onStartShouldSetResponderCapture={catchForKeyboard} style={{ flex: 1, backgroundColor: colors.base }}>
      <SafeAreaProvider style={{ flex: 1 }}>
        <StatusBar style="light" />
        {!saved || (!fontsLoaded && !fontError) ? <View style={{ flex: 1 }} /> : paired
          ? <Player connectionError={settling || !prolongedLoss ? null : networkError} onChangeServer={changeServer} />
          : <Pairing savedAddress={changingServer ? null : saved.address} initialError={networkError}
            onCancel={changingServer ? () => {
              void restore().then(value => { setSaved(value); setNetworkError(null); setChangingServer(false); }).catch(error => setNetworkError(String(error)));
            } : undefined}
            onPaired={() => { setNetworkError(null); setChangingServer(false); setSaved(current => ({ address: current?.address ?? null, paired: true })); }} />}
        {/* Unpaired, there's no server to wait for. */}
        <StartupSplash ready={!!saved && (fontsLoaded || !!fontError) && (!paired || (!launching && (libraryAnswered || waited)))} />
        {paired && <TextInputWarmup />}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
