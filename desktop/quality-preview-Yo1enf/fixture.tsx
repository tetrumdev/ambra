import '../src/design-system/tokens.css';
import '../src/design-system/fonts.css';
import '../src/design-system/base-controls.css';
import '../src/design-system/controls.css';
import '../src/App.css';
import '../src/components/ExtraCtrls.css';
import '../src/design-system/light-theme.css';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { QualityLight } from '../src/components/QualityLight';
import type { Track } from '../src/types/music';

const scenario = new URLSearchParams(location.search);
const exact = scenario.get('source') === 'exact';
document.documentElement.dataset.theme = scenario.get('theme') || 'dark';
document.documentElement.setAttribute('data-reduce-motion', '');
const track = { provider: exact ? 'qobuz' : 'spotify' } as Track;
const audioQuality = exact ? {
  codec: 'flac', bitDepth: 24, sampleRateHz: 96000, channels: 2, bitPerfect: true, bitrateKbps: 2294,
} : {
  playbackBackend: 'soloist' as const, codec: 'flac', requestedQuality: 'lossless', sourceFormatVerified: false,
  sampleRateHz: 48000, channels: 2, resampledToHz: 44100,
  captureFormat: { codec: 'flac', sampleFormat: 's32le', sampleRate: 48000, channels: 2 },
};
flushSync(() => createRoot(document.querySelector('#root')!).render(
  <div style={{position: 'fixed', left: scenario.get('anchor') === 'edge' ? 12 : 'calc(50% - 14px)', bottom: 28}}>
    <QualityLight track={track} audioQuality={audioQuality} />
  </div>
));
document.querySelector<HTMLButtonElement>('.qualityLightButton')!.click();
