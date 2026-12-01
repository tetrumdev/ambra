use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use librespot_playback::{
    audio_backend::{Sink, SinkResult},
    convert::Converter,
    decoder::AudioPacket,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::live_pcm::{self, StreamInfo};

const BUFFER_PACKETS: usize = 48;
const LEAD: Duration = Duration::from_millis(160);

#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub id: String,
    pub position: f64,
}

impl Source {
    pub fn url(&self) -> String {
        format!("/api/playback/live/{}", self.id)
    }
}

#[derive(Default)]
pub struct Audio(Mutex<Option<Segment>>);

struct Segment {
    info: StreamInfo,
    pending: VecDeque<Bytes>,
    sender: Option<mpsc::Sender<Bytes>>,
    consumer: Option<String>,
    claimed: bool,
    cancel: CancellationToken,
}

impl Drop for Segment {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Audio {
    pub fn start(&self, track_id: String, duration_ms: u32, position_ms: u32) {
        let info = StreamInfo {
            stream_id: uuid::Uuid::new_v4().simple().to_string(),
            track_id,
            generation: 0,
            format: Default::default(),
            start_position_seconds: f64::from(position_ms) / 1000.0,
            duration_seconds: f64::from(duration_ms) / 1000.0,
            created_at_ms: super::spotify::epoch_ms(),
            requested_quality: "high".into(),
            source_format_verified: false,
        };
        *self.0.lock().unwrap() = Some(Segment {
            info,
            pending: VecDeque::new(),
            sender: None,
            consumer: None,
            claimed: false,
            cancel: CancellationToken::new(),
        });
    }

    pub fn stop(&self) {
        self.0.lock().unwrap().take();
    }

    pub fn source(&self) -> Option<Source> {
        self.0.lock().unwrap().as_ref().map(|segment| Source {
            id: segment.info.stream_id.clone(),
            position: segment.info.start_position_seconds,
        })
    }

    pub fn owns(&self, id: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|segment| segment.info.stream_id == id)
    }

    pub fn allow(&self, source: &Source, endpoint: &str) -> bool {
        let mut guard = self.0.lock().unwrap();
        let Some(segment) = guard
            .as_mut()
            .filter(|segment| segment.info.stream_id == source.id)
        else {
            return false;
        };
        if segment.claimed {
            return false;
        }
        segment.consumer = Some(endpoint.to_owned());
        true
    }

    pub fn open(&self, id: &str, caller: &crate::access::Caller) -> Result<Response, StatusCode> {
        let mut guard = self.0.lock().unwrap();
        let segment = guard
            .as_mut()
            .filter(|segment| {
                segment.info.stream_id == id
                    && segment.consumer.is_some()
                    && caller
                        .client_id
                        .as_ref()
                        .is_none_or(|client| Some(client) == segment.consumer.as_ref())
            })
            .ok_or(StatusCode::NOT_FOUND)?;
        if segment.claimed {
            return Err(StatusCode::CONFLICT);
        }
        let header = segment
            .info
            .header()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let (sender, receiver) = mpsc::channel(BUFFER_PACKETS);
        for packet in segment.pending.drain(..) {
            let _ = sender.try_send(packet);
        }
        segment.sender = Some(sender);
        segment.claimed = true;
        let body = stream_body(header, receiver, segment.cancel.clone());
        Ok((
            [
                (header::CONTENT_TYPE, live_pcm::MIME),
                (header::CACHE_CONTROL, "no-store"),
            ],
            body,
        )
            .into_response())
    }

    fn write(&self, packet: Bytes) {
        let mut guard = self.0.lock().unwrap();
        let Some(segment) = guard.as_mut() else {
            return;
        };
        if let Some(sender) = &segment.sender {
            if sender.try_send(packet).is_err() {
                // A lagging output must recover from a fresh position, without playing stale samples.
                segment.cancel.cancel();
                segment.sender = None;
            }
        } else if !segment.claimed && segment.pending.len() < BUFFER_PACKETS {
            segment.pending.push_back(packet);
        } else if !segment.claimed {
            // The output didn't open the stream in time. Prevent a discontinuous stream.
            segment.claimed = true;
            segment.pending.clear();
        }
    }
}

fn stream_body(
    header: Vec<u8>,
    receiver: mpsc::Receiver<Bytes>,
    cancel: CancellationToken,
) -> Body {
    use futures_util::{StreamExt, stream};
    let packets = stream::unfold((receiver, cancel), |(mut receiver, cancel)| async move {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            packet = receiver.recv() => packet.map(|packet| (packet, (receiver, cancel))),
        }
    });
    let stream = stream::iter([Bytes::from(header)])
        .chain(packets)
        .chain(stream::iter([Bytes::from(live_pcm::end_frame())]))
        .map(Ok::<_, std::convert::Infallible>);
    Body::from_stream(stream)
}

pub struct PcmSink {
    audio: Arc<Audio>,
    next: Instant,
}

impl PcmSink {
    pub fn new(audio: Arc<Audio>) -> Self {
        Self {
            audio,
            next: Instant::now(),
        }
    }
}

impl Sink for PcmSink {
    fn start(&mut self) -> SinkResult<()> {
        self.next = Instant::now() - LEAD;
        Ok(())
    }

    fn stop(&mut self) -> SinkResult<()> {
        self.audio.stop();
        Ok(())
    }

    fn write(&mut self, packet: AudioPacket, converter: &mut Converter) -> SinkResult<()> {
        let AudioPacket::Samples(samples) = packet else {
            return Ok(());
        };
        let now = Instant::now();
        // Spotify's decoder runs as fast as the sink lets it. Keep its clock real-time
        // with a short lead for the native output's stream buffer, even without a reader.
        self.next = self.next.max(now - LEAD);
        for samples in samples.chunks(live_pcm::MAX_CHUNK / size_of::<i32>()) {
            let converted = converter.f64_to_s32(samples);
            let pcm: Vec<u8> = converted
                .iter()
                .flat_map(|sample| sample.to_le_bytes())
                .collect();
            if let Ok(frame) = live_pcm::audio_frame(&pcm) {
                self.audio.write(Bytes::from(frame));
            }
            self.next +=
                Duration::from_secs_f64(pcm.len() as f64 / live_pcm::BYTES_PER_SECOND as f64);
            if let Some(wait) = self.next.checked_duration_since(Instant::now()) {
                std::thread::sleep(wait);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::Caller;

    #[tokio::test]
    async fn a_seek_or_transfer_only_streams_samples_from_the_new_position() {
        let audio = Audio::default();
        let selected = Caller {
            client_id: Some("desk".into()),
        };
        let other = Caller {
            client_id: Some("other".into()),
        };
        audio.start("spotify:track:one".into(), 60_000, 12_000);
        let first = audio.source().unwrap();
        assert!(audio.allow(&first, "desk"));
        assert_eq!(
            audio.open(&first.id, &other).unwrap_err(),
            StatusCode::NOT_FOUND
        );
        let old = audio.open(&first.id, &selected).unwrap().into_body();
        assert_eq!(
            audio.open(&first.id, &selected).unwrap_err(),
            StatusCode::CONFLICT
        );
        audio.write(Bytes::from(live_pcm::audio_frame(&[1; 8]).unwrap()));

        audio.start("spotify:track:one".into(), 60_000, 40_000);
        let sought = audio.source().unwrap();
        assert_ne!(sought.id, first.id);
        assert!(!audio.allow(&first, "desk"));
        assert!(audio.allow(&sought, "desk"));
        audio.write(Bytes::from(live_pcm::audio_frame(&[2; 8]).unwrap()));
        let new = audio.open(&sought.id, &selected).unwrap().into_body();

        let old = axum::body::to_bytes(old, 8192).await.unwrap();
        let mut old = old.as_ref();
        assert_eq!(
            StreamInfo::read(&mut old).unwrap().start_position_seconds,
            12.0
        );
        assert_eq!(live_pcm::read_frame(&mut old, false).unwrap(), None);

        // Read the new stream's first samples before the receive side pauses.
        use http_body_util::BodyExt;
        let mut new = new;
        let header = new.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(
            StreamInfo::read(&mut header.as_ref())
                .unwrap()
                .start_position_seconds,
            40.0
        );
        let samples = new.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(
            live_pcm::read_frame(&mut samples.as_ref(), false).unwrap(),
            Some(vec![2; 8])
        );
        audio.stop();
        let end = new.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(
            live_pcm::read_frame(&mut end.as_ref(), false).unwrap(),
            None
        );
    }
}
