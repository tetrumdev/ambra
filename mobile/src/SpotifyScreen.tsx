import { useEffect, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, Alert, Animated, Linking, ScrollView, StyleSheet, Text, View, useAnimatedValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SoloistStatus } from "../../desktop/src/api/spotifyPlayback";
import { request } from "./client";
import { Button, Field } from "./DesignControls";
import { ListScrollbar, useScrollFrame } from "./ListScrollbar";
import { CompactBar, FrontPageScroll, PageHeader, reason, useNavigation } from "./navigation";
import { Toggle } from "./SettingsScreen";
import { colors, fonts, radius, space, textSize } from "./theme";

const playbackStates: Record<SoloistStatus["state"], string> = {
  not_installed: "Soloist isn’t installed", downloading: "Downloading Soloist", unsupported_platform: "Soloist is unavailable on this platform",
  api_key_required: "Soloist needs an API key", pairing_required: "Soloist needs pairing", ready: "Soloist is ready",
  playing: "Playing", paused: "Paused", buffering: "Buffering", updating: "Updating Soloist",
  expired: "The Soloist build has expired", error: "Soloist needs attention",
};

const post = <T,>(path: string, body: unknown, seconds: number) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body ?? {}), timeoutMs: seconds * 1000 });

/**
 * Desktop's Spotify playback settings (`desktop/src/components/SpotifyPlaybackSettings.tsx`) for
 * the selected server: lossless playback through Soloist, its pairing, and Spotify Connect.
 */
export function SpotifyScreen() {
  const { bottomInset } = useNavigation();
  const scroll = useAnimatedValue(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const bar = useScrollFrame();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<SoloistStatus | null>(null);
  const [spotifyConnected, setSpotifyConnected] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [consent, setConsent] = useState(false);
  const [clientId, setClientId] = useState("");
  const [pairing, setPairing] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const [value, auth] = await Promise.all([
          request<SoloistStatus>("/api/spotify/playback/status"),
          request<{ spotify?: boolean }>("/api/auth/status").catch(() => null),
        ]);
        if (disposed) return;
        setStatus(value);
        if (auth) setSpotifyConnected(Boolean(auth.spotify));
        setStatusError("");
      } catch (failure) { if (!disposed) setStatusError(reason(failure, "Couldn't read Spotify playback status.")); }
      finally { if (!disposed) timer = setTimeout(refresh, 3000); }
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, []);
  const openBrowserLink = (url: string) => {
    void Linking.openURL(url).catch(() => setError("Couldn’t open the Spotify link in your browser."));
  };
  const work = async (progress: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(progress); setMessage(""); setError("");
    try { await action(); }
    catch (failure) { setError(reason(failure, "That didn't work.")); }
    finally { setBusy(""); }
  };
  const run = (path: string, progress: string, done: string, pair = false) => void work(progress, async () => {
    setStatus(await post<SoloistStatus>(path, undefined, 30));
    setPairing(pair);
    setMessage(done);
  });
  const setup = () => void work("Preparing Soloist. Installation may take a few minutes…", async () => {
    const result = await post<SoloistStatus>("/api/local/spotify/playback?waitForInstall=true", { losslessEnabled: true, downloadConsent: true, apiKey: apiKey.trim() || undefined }, 360);
    setStatus(result);
    setApiKey("");
    if (!result.losslessEnabled || !result.downloadConsent) throw new Error("Lossless playback was disabled during setup. Try setup again to enable it.");
    if (!result.build || result.state === "expired") throw new Error(result.error?.message ?? "Soloist installation did not finish. Check for updates or try setup again.");
    if (!(result.paired && result.accountMatches)) {
      setStatus(await post<SoloistStatus>("/api/local/spotify/soloist/pair", undefined, 30));
      setPairing(true);
    } else setMessage("Soloist is installed and paired.");
  });
  const confirm = (title: string, description: string, action: string, then: () => void) =>
    Alert.alert(title, description, [{ text: "Cancel", style: "cancel" }, { text: action, style: "destructive", onPress: then }]);
  const pairHint = pairing && !(status?.paired && status.accountMatches) && !status?.error;
  const renderer = status?.effectiveRenderer === "soloist" ? "Soloist" : status?.effectiveRenderer === "librespot" ? "Librespot" : null;
  const disabled = Boolean(busy);
  return <View style={styles.screen}>
    <FrontPageScroll as={Animated.ScrollView} list={list} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" onLayout={bar.onLayout} onContentSizeChange={bar.onContentSizeChange} style={styles.screen}
      scrollEventThrottle={16} onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scroll } } }], { useNativeDriver: true })} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
      <PageHeader title="Spotify" scroll={scroll} />
      <View style={styles.body}>
        {!status && !statusError && <ActivityIndicator color={colors.muted} style={styles.loading} />}
        {statusError ? <Text accessibilityRole="alert" style={styles.error}>{statusError}</Text> : null}
        {status && <>
          <View style={styles.card}>
            <Text style={styles.name}>{status.preferredQuality === "lossless" ? "Lossless preferred" : "High quality"}</Text>
            <Text style={styles.detail}>{[playbackStates[status.state], renderer && `Current renderer: ${renderer}`].filter(Boolean).join(" · ")}</Text>
            {status.losslessEnabled && <Button title="Check for updates" disabled={disabled} style={styles.button}
              onPress={() => run("/api/local/spotify/soloist/check", "Checking for updates…", "Soloist update check requested.")} />}
          </View>
          <Text accessibilityRole="header" style={styles.sectionTitle}>Lossless playback</Text>
          <View style={styles.card}>
            <Text style={styles.note}>{spotifyConnected ? "Soloist runs on the server and pairs with the Spotify account connected to Ambra." : "Sign in to Spotify on the server before setting up lossless playback."}</Text>
            <Text accessibilityRole="link" style={[styles.help, styles.link]}
              onPress={() => openBrowserLink("https://developer.spotify.com/dashboard/soloist")}>Get a personal API key from Spotify</Text>
            {status.error && <Text accessibilityRole="alert" style={styles.error}>{status.error.message}</Text>}
            <Text style={styles.label}>Soloist API key</Text>
            <Field value={apiKey} onChangeText={setApiKey} secureTextEntry autoCapitalize="none" autoCorrect={false} editable={!disabled && spotifyConnected}
              placeholder={status.apiKeyPresent ? "Saved key" : undefined} accessibilityLabel="Soloist API key" style={styles.input} />
            <Text style={styles.help}>The key is stored on the server.</Text>
            {!status.downloadConsent && <View style={styles.row}>
              <Text style={[styles.help, styles.grow]}>Allow Ambra to download Soloist and install automatic updates on the server. <Text accessibilityRole="link" style={styles.link}
                onPress={() => openBrowserLink("https://developer.spotify.com/documentation/soloist/reference/downloads-and-updates")}>Spotify’s download terms</Text></Text>
              <Toggle accessibilityLabel="Allow Soloist downloads and updates" value={consent} disabled={disabled || !spotifyConnected} onValueChange={setConsent} />
            </View>}
            <Button title={status.losslessEnabled ? "Run setup again" : "Set up lossless"} variant="primary" style={styles.button}
              disabled={disabled || !spotifyConnected || !(status.apiKeyPresent || apiKey.trim()) || !(status.downloadConsent || consent)} onPress={setup} />
            {status.losslessEnabled && status.build && !status.paired && <Button title="Pair in Spotify" disabled={disabled || !spotifyConnected} style={styles.button}
              onPress={() => run("/api/local/spotify/soloist/pair", "Starting pairing…", "Soloist pairing started.", true)} />}
            {status.losslessEnabled && <Button title="Disable lossless" disabled={disabled} style={styles.button}
              onPress={() => void work("Disabling lossless…", async () => {
                setStatus(await post<SoloistStatus>("/api/local/spotify/playback", { losslessEnabled: false, downloadConsent: false }, 30));
                setMessage("Lossless playback disabled.");
              })} />}
            {pairHint && <Text accessibilityRole="alert" style={styles.note}>Open Spotify on the same network. In its device picker, select Ambra Soloist Pairing within five minutes.</Text>}
          </View>
          {(status.losslessEnabled || status.paired) && <>
            <Text accessibilityRole="header" style={styles.sectionTitle}>Soloist account</Text>
            <View style={styles.card}>
              <Text style={styles.detail}>{status.accountMatches === false ? "Paired with a different Spotify account" : status.paired ? "Paired" : "Waiting to pair"}</Text>
              <Button title="Reset pairing" disabled={disabled} style={styles.button} onPress={() => confirm("Reset Soloist pairing?",
                "Ambra will clear the saved pairing. You can pair Soloist again in Spotify.", "Reset pairing",
                () => run("/api/local/spotify/soloist/reset", "Resetting pairing…", "Soloist pairing reset."))} />
              <Button title="Sign out of Soloist" disabled={disabled} style={styles.button} onPress={() => confirm("Sign out of Soloist?",
                "This clears the Soloist session and disables lossless playback. Your Spotify account stays connected to Ambra.", "Sign out",
                () => run("/api/local/spotify/soloist/sign-out", "Signing out of Soloist…", "Signed out of Soloist."))} />
            </View>
          </>}
          <Text accessibilityRole="header" style={styles.sectionTitle}>Spotify Connect authorization</Text>
          <View style={styles.card}>
            <Text style={styles.label}>Spotify Developer client ID</Text>
            <Field value={clientId} onChangeText={setClientId} autoCapitalize="none" autoCorrect={false} editable={!disabled && spotifyConnected}
              accessibilityLabel="Spotify Developer client ID" style={styles.input} />
            <Text style={styles.help}>{spotifyConnected ? "Use the client ID for your Spotify Developer app." : "Sign in to Spotify to authorize your Developer app."}</Text>
            <Text accessibilityRole="link" style={[styles.help, styles.link]}
              onPress={() => openBrowserLink("https://developer.spotify.com/dashboard")}>Open the Spotify Developer Dashboard</Text>
            <Button title="Authorize Spotify Connect" variant="primary" disabled={disabled || !spotifyConnected || !clientId.trim()} style={styles.button}
              onPress={() => void work("Finish Spotify authorization in the browser…", async () => {
                await post("/api/local/spotify/connect/authorize", { clientId: clientId.trim() }, 180);
                setClientId("");
                setMessage("Spotify Connect authorization saved.");
              })} />
          </View>
        </>}
        {busy ? <Text accessibilityRole="alert" style={styles.note}>{busy}</Text> : null}
        {message ? <Text accessibilityRole="alert" style={styles.note}>{message}</Text> : null}
        {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
      </View>
    </FrontPageScroll>
    <ListScrollbar scroll={scroll} list={list} content={bar.content} viewport={bar.viewport} top={insets.top + 48} bottom={bottomInset} />
    <CompactBar title="Spotify" scroll={scroll} />
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.base },
  body: { paddingHorizontal: 20 },
  sectionTitle: { color: colors.text, fontFamily: fonts.sans, fontSize: 18, fontWeight: "600", marginTop: 28, marginBottom: 12 },
  card: { backgroundColor: colors.raised, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: "continuous", paddingHorizontal: 16, paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, marginTop: space.sm },
  grow: { flex: 1 },
  name: { color: colors.text, fontFamily: fonts.sans, fontSize: textSize.body, marginTop: 8 },
  label: { color: colors.secondary, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 12 },
  detail: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, marginTop: 5, marginBottom: 4 },
  help: { color: colors.faint, fontFamily: fonts.sans, fontSize: textSize.caption, lineHeight: 18, marginTop: 6 },
  link: { color: colors.secondary, textDecorationLine: "underline" },
  note: { color: colors.muted, fontFamily: fonts.sans, fontSize: textSize.detail, lineHeight: 20, marginTop: 8 },
  error: { color: colors.error, fontFamily: fonts.sans, fontSize: textSize.small, marginTop: 8 },
  input: { marginTop: 6 },
  button: { marginVertical: 6 },
  loading: { marginVertical: 16 },
});
