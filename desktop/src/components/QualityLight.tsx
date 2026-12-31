import { useRef, useState } from "react";
import type { AudioQuality, Track } from "../types/music";
import { signalPathQuality } from "../utils/audioQuality";
import { qualityIndicators, type QualityIndicator } from "../utils/preferences";
import { AudioControlsMenu } from "./AudioControlsMenu";
import { IconButton } from "../design-system/IconButton";
import { moveMenuFocus } from "../design-system/menuNavigation";
import "./QualityLight.css";

type QualityLightProps = {
  track: Track;
  audioQuality?: AudioQuality | null;
  type: QualityIndicator;
  onTypeChange: (type: QualityIndicator) => void;
};

/** The playing song's quality, as a colored light or in full; clicking it shows the whole signal path, right-clicking it switches between the two. */
export function QualityLight({ track, audioQuality, type, onTypeChange }: QualityLightProps) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<"path" | "type" | null>(null);
  const close = () => setOpen(null);
  const quality = signalPathQuality(track, audioQuality);
  const full = type === "full";
  return (
    <div className="qualityLight" data-type={type}>
      <button
        ref={button}
        type="button"
        className={full ? "qualityDetails" : "qualityLightButton uiIconButton"}
        data-tier={quality.tier}
        aria-label={`Audio quality: ${full ? quality.summary : quality.label}`}
        aria-expanded={open !== null}
        aria-haspopup="dialog"
        data-tooltip={open ? undefined : full ? quality.summary : quality.label}
        data-tooltip-overflow={full ? "" : undefined}
        onClick={() => setOpen(current => current === "path" ? null : "path")}
        onContextMenu={event => { event.preventDefault(); setOpen("type"); }}
      >
        {full ? quality.summary : <span className="qualityLightDot" aria-hidden="true" />}
      </button>
      {open === "type" && (
        <AudioControlsMenu key="type" anchor={button} onClose={close} label="Quality indicator" align="center" className="qualityTypeMenu">
          <div role="radiogroup" aria-label="Quality indicator" onKeyDown={event => moveMenuFocus(event)}>
            {qualityIndicators.map(({ value, label }) => (
              <button key={value} type="button" role="radio" className="uiMenuOption" aria-checked={value === type}
                onClick={() => { close(); if (value !== type) onTypeChange(value); }}>
                <span className="uiMenuCheck" aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        </AudioControlsMenu>
      )}
      {open === "path" && (
        <AudioControlsMenu key="path" anchor={button} onClose={close} label="Signal path" align="center" className="qualityPanel">
          <div className="qualityPanelHeader" data-tier={quality.tier}>
            <span className="qualityLightDot" aria-hidden="true" />
            <div className="qualityPanelHeading">
              <span className="qualityPanelTitle">{quality.label}</span>
              {quality.tier === "bitPerfect" && <span className="qualityPanelSubtitle">{quality.name}</span>}
            </div>
            <IconButton icon="/x.svg" label="Close signal path" onClick={close} />
          </div>
          <dl className="qualityPanelRows">
            {quality.rows.map(row => (
              <div key={row.label} className="qualityPanelRow">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
          {quality.note && <p className="qualityPanelNote">{quality.note}</p>}
        </AudioControlsMenu>
      )}
    </div>
  );
}
