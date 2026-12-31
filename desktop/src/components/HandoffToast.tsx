import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { coreCommand, coreView, subscribeCore, type CoreOutput } from "../api/core";
import { getServerConnection } from "../api/serverConnection";
import { useAudioSettings } from "../hooks/AudioSettingsContext";
import { useStableCallback } from "../hooks/useStableCallback";
import { handoffOffer, offerStands, OFFER_AGAIN_MS, OFFER_SHOWN_MS, type HandoffOffer } from "../utils/handoff";
import { invokeOn, outputOnThisComputer } from "../utils/playbackTarget";
import { allowHost, listenAlong } from "../utils/listenAlong";
import { announceShortcut } from "../utils/shortcuts";
import { onWindowResume } from "../utils/windowResume";
import "./ShortcutToast.css";

type Offer = HandoffOffer<CoreOutput> & { to: CoreOutput };

/**
 * Offers to move the music, or play it on both: here when it plays on another device as this
 * window opens or comes to the front, there when another device comes online while it plays here.
 */
export function HandoffToast() {
  const view = useSyncExternalStore(subscribeCore, coreView);
  const audio = useAudioSettings();
  const [offer, setOffer] = useState<Offer | null>(null);
  /** When each was last offered; one the listener closed isn't offered again until the app is next started. */
  const offeredAt = useRef(new Map<string, number>());
  const opening = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideLater = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOffer(null), OFFER_SHOWN_MS);
  };
  const consider = useStableCallback((opened: boolean) => {
    if (document.hidden) return;
    const current = coreView();
    const next = handoffOffer(current, getServerConnection()?.clientId, opened) as HandoffOffer<CoreOutput> | null;
    const to = next?.kind === "there" ? current?.arrival?.output : outputOnThisComputer(audio?.settings);
    if (!next || !to || performance.now() - (offeredAt.current.get(next.key) ?? -Infinity) < OFFER_AGAIN_MS) return;
    offeredAt.current.set(next.key, performance.now());
    setOffer({ ...next, to });
    hideLater();
    // Fetched ahead there, so the song goes on sooner if it moves.
    const source = current?.loadedSource;
    if (source && !next.friend && !source.includes("/api/playback/live/")) void invokeOn(to, "warm_native_audio", { source }).catch(() => {});
  });
  // This computer's outputs load on their own; until they have, there is nowhere to offer to play.
  const ready = Boolean(outputOnThisComputer(audio?.settings));
  useEffect(() => {
    if (!view || !ready) return;
    setOffer(shown => shown && offerStands(shown, view) ? shown : null);
    const opened = opening.current;
    opening.current = false;
    consider(opened);
  }, [view, ready, consider]);
  useEffect(() => {
    const stop = onWindowResume(() => consider(true));
    return () => { stop(); clearTimeout(timer.current); };
  }, [consider]);
  const send = (action: string, details: Record<string, unknown>) => {
    setOffer(null);
    void coreCommand(action, details).catch(error => announceShortcut(error instanceof Error ? error.message : String(error)));
  };
  const play = (outputs: CoreOutput[]) => send("outputs", { outputs });
  const close = () => { if (offer) offeredAt.current.set(offer.key, Infinity); setOffer(null); };
  return <div className="shortcutToast" role="status" aria-live="polite">
    {offer && <span className="shortcutToastBody uiFeedbackPill" data-offer="" key={offer.key}
      onPointerEnter={() => clearTimeout(timer.current)} onFocus={() => clearTimeout(timer.current)} onPointerLeave={hideLater} onBlur={hideLater}>
      <span className="shortcutToastText">{offer.kind === "here" ? `Playing on ${offer.name}` : `${offer.name} is online`}</span>
      {/* A friend can only join in: the music stays with its owner. */}
      {!offer.friend && <button type="button" className="toastAction" onClick={() => play([offer.to])}>{offer.kind === "here" ? "Play here" : "Hand off"}</button>}
      <button type="button" className="toastAction" data-quiet={offer.friend ? undefined : ""} onClick={() => offer.friend
        ? send("friend", { endpointId: offer.to.endpointId, listening: true }) : play([...offer.playing, offer.to])}>Play together</button>
      <CloseToast onClick={close} />
    </span>}
  </div>;
}

function CloseToast({ onClick }: { onClick: () => void }) {
  return <button type="button" className="toastClose" aria-label="Dismiss" onClick={onClick}><img src="/x.svg" alt="" /></button>;
}

/** On a friend's device: the host would like their music to play here. */
export function InviteToast() {
  const along = useSyncExternalStore(subscribeCore, coreView)?.listeningAlong;
  const audio = useAudioSettings();
  const asked = along?.asked ?? false;
  const [answered, setAnswered] = useState(false);
  useEffect(() => { if (!asked) setAnswered(false); }, [asked]);
  const answer = (work?: () => Promise<unknown>) => { setAnswered(true); void work?.(); };
  return <div className="shortcutToast" role="status" aria-live="polite">
    {along && asked && !answered && <span className="shortcutToastBody uiFeedbackPill" data-offer="">
      <span className="shortcutToastText">{along.host} wants to play here</span>
      <button type="button" className="toastAction" onClick={() => answer(() => listenAlong(audio?.settings))}>Allow once</button>
      <button type="button" className="toastAction" data-quiet="" onClick={() => answer(async () => { await allowHost(true); await listenAlong(audio?.settings); })}>Always allow</button>
      <CloseToast onClick={() => answer()} />
    </span>}
  </div>;
}
