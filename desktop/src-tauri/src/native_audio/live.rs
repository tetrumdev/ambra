//! Lossless, nonseekable capture delivery with bounded in-memory buffering.
use super::{AudioQuality, StreamSpec};
use crate::live_pcm::{self, StreamInfo};
use crossbeam_channel::{Receiver, bounded};
use oxideav_core::{CodecId, CodecParameters, Decoder, Frame, Packet, TimeBase};
use std::{
    io::{self, Read},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

pub(super) struct LivePcm {
    source: HttpStream,
    info: StreamInfo,
    flac: Option<Box<dyn Decoder>>,
    scratch: Vec<f64>,
    ended: bool,
}
impl LivePcm {
    pub fn open(source: String, position: f64) -> Result<Self, String> {
        let expected_id = super::decoder::live_stream_id(&source).ok_or("Invalid live PCM URL")?;
        let mut source = HttpStream::open(source)?;
        let info = StreamInfo::read(&mut source)
            .map_err(|error| format!("Live PCM initialization failed: {error}"))?;
        if info.stream_id != expected_id
            || (info.start_position_seconds - position).abs() > 0.1
            || source.compressed != (info.format.codec == "flac")
        {
            return Err(
                "Live PCM stream does not match the requested playback generation or position"
                    .into(),
            );
        }
        let flac = source
            .compressed
            .then(|| open_flac(&mut source, info.format.sample_rate))
            .transpose()?;
        Ok(Self {
            source,
            info,
            flac,
            scratch: Vec::new(),
            ended: false,
        })
    }
    pub fn spec(&self) -> StreamSpec {
        StreamSpec {
            sample_rate: self.info.format.sample_rate,
            channels: 2,
            bits_per_sample: 32,
            requantize: true,
        }
    }
    pub fn duration_seconds(&self) -> f64 {
        self.info.duration_seconds
    }
    pub fn audio_quality(&self) -> AudioQuality {
        AudioQuality {
            codec: if self.flac.is_some() {
                "flac"
            } else {
                "pcm_s32le"
            }
            .into(),
            sample_rate_hz: self.info.format.sample_rate,
            bit_depth: None,
            channels: 2,
            bitrate_kbps: self.flac.is_none().then(|| f64::from(self.info.format.sample_rate) * 64.0 / 1000.0),
            bitrate_is_estimate: false,
            normalization_gain_db: None,
            capture_format: Some(self.info.format.clone()),
            requested_quality: Some(self.info.requested_quality.clone()),
            source_format_verified: Some(false),
            resampled_to_hz: None,
            bit_perfect: false,
        }
    }
    pub fn decode_next(&mut self) -> Result<Option<&[f64]>, String> {
        if self.ended {
            return Ok(None);
        }
        match live_pcm::read_frame(&mut self.source, self.flac.is_some())
            .map_err(|error| format!("Live PCM stream interrupted: {error}"))?
        {
            None => {
                self.ended = true;
                Ok(None)
            }
            Some(bytes) => {
                let bytes = match &mut self.flac {
                    Some(decoder) => decode_flac(decoder.as_mut(), bytes, self.info.format.sample_rate)?,
                    None => bytes,
                };
                self.scratch.clear();
                self.scratch.extend(bytes.chunks_exact(4).map(|sample| {
                    f64::from(i32::from_le_bytes(sample.try_into().unwrap())) / 2147483648.0
                }));
                Ok(Some(&self.scratch))
            }
        }
    }
}

fn open_flac(source: &mut impl Read, sample_rate: u32) -> Result<Box<dyn Decoder>, String> {
    let mut streaminfo = [0; live_pcm::FLAC_STREAMINFO_BYTES];
    source
        .read_exact(&mut streaminfo)
        .map_err(|error| error.to_string())?;
    if streaminfo[..4] != [0x80, 0, 0, 34] {
        return Err("Invalid live FLAC STREAMINFO header".into());
    }
    let info = oxideav_flac::metadata::StreamInfo::parse(&streaminfo[4..])
        .map_err(|error| error.to_string())?;
    if info.sample_rate != sample_rate || info.channels != 2 || info.bits_per_sample != 32 {
        return Err("Unexpected live FLAC audio format".into());
    }
    let mut params = CodecParameters::audio(CodecId::new("flac"));
    params.extradata = streaminfo.to_vec();
    oxideav_flac::decoder::make_decoder(&params).map_err(|error| error.to_string())
}

fn decode_flac(decoder: &mut dyn Decoder, bytes: Vec<u8>, sample_rate: u32) -> Result<Vec<u8>, String> {
    let header =
        oxideav_flac::frame::parse_frame_header(&bytes).map_err(|error| error.to_string())?;
    if header.channels.channel_count() != 2
        || (header.sample_rate != 0 && header.sample_rate != sample_rate)
        || !matches!(header.bits_per_sample, 0 | 32)
        || header.block_size as usize > live_pcm::MAX_CHUNK / live_pcm::FRAME_BYTES
    {
        return Err("Unexpected live FLAC packet format".into());
    }
    decoder
        .send_packet(&Packet::new(0, TimeBase::new(1, sample_rate as i64), bytes))
        .map_err(|error| error.to_string())?;
    let Frame::Audio(frame) = decoder.receive_frame().map_err(|error| error.to_string())? else {
        return Err("Live FLAC packet did not contain audio".into());
    };
    let [pcm]: [Vec<u8>; 1] = frame
        .data
        .try_into()
        .map_err(|_| "Invalid live FLAC sample layout")?;
    Ok(pcm)
}

/// Async HTTP reader isolated from the audio worker. Both chunk queue and network reads are
/// bounded. Drop cancels a pending request/read, including when the network goes away.
struct HttpStream {
    receiver: Receiver<Result<Vec<u8>, String>>,
    chunk: io::Cursor<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    compressed: bool,
}
impl HttpStream {
    fn open(url: String) -> Result<Self, String> {
        let (sender, receiver) = bounded(2);
        let (format_sender, format_receiver) = bounded(1);
        let cancel = Arc::new(AtomicBool::new(false));
        let stopped = cancel.clone();
        std::thread::Builder::new()
            .name("ambra-live-pcm".into())
            .spawn(move || {
                let result = (|| {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|_| "Could not initialize live HTTP runtime".to_owned())?;
                    runtime.block_on(async {
                        let client = reqwest::Client::builder()
                            .connect_timeout(Duration::from_secs(3))
                            .read_timeout(Duration::from_secs(35))
                            .build()
                            .map_err(|_| "Could not initialize live HTTP client".to_owned())?;
                        let cancelled = async {
                            loop {
                                if stopped.load(Ordering::Acquire) {
                                    return;
                                }
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                        };
                        let receive = async {
                            let mut response = client
                                .get(url)
                                .header(reqwest::header::ACCEPT, live_pcm::FLAC_MIME)
                                .send()
                                .await
                                .map_err(|_| {
                                    "Could not connect to the live PCM stream".to_owned()
                                })?;
                            if !response.status().is_success() {
                                return Err(format!(
                                    "Live PCM server answered HTTP {}",
                                    response.status().as_u16()
                                ));
                            }
                            let mime = response
                                .headers()
                                .get(reqwest::header::CONTENT_TYPE)
                                .and_then(|value| value.to_str().ok());
                            if !matches!(mime, Some(live_pcm::MIME | live_pcm::FLAC_MIME))
                                || response.content_length().is_some()
                            {
                                return Err(
                                    "Server did not provide a nonseekable live PCM response".into(),
                                );
                            }
                            format_sender
                                .send(mime == Some(live_pcm::FLAC_MIME))
                                .map_err(|_| "Live audio reader was cancelled".to_owned())?;
                            while let Some(chunk) = response.chunk().await.map_err(|_| {
                                "Live PCM network read failed or timed out".to_owned()
                            })? {
                                for part in chunk.chunks(64 * 1024) {
                                    let mut pending = Ok(part.to_vec());
                                    loop {
                                        if stopped.load(Ordering::Acquire) {
                                            return Ok(());
                                        }
                                        match sender
                                            .send_timeout(pending, Duration::from_millis(100))
                                        {
                                            Ok(()) => break,
                                            Err(crossbeam_channel::SendTimeoutError::Timeout(
                                                value,
                                            )) => pending = value,
                                            Err(_) => return Ok(()),
                                        }
                                    }
                                }
                            }
                            Ok::<_, String>(())
                        };
                        tokio::select! { _ = cancelled => Ok(()), result = receive => result }
                    })
                })();
                if let Err(error) = result {
                    let _ = sender.send_timeout(Err(error), Duration::from_secs(1));
                }
            })
            .map_err(|_| "Could not start live PCM reader".to_owned())?;
        let compressed = format_receiver
            .recv_timeout(Duration::from_secs(40))
            .map_err(|_| {
                cancel.store(true, Ordering::Release);
                match receiver.try_recv() {
                    Ok(Err(error)) => error,
                    _ => "Could not open the live audio stream".into(),
                }
            })?;
        Ok(Self {
            receiver,
            chunk: io::Cursor::new(Vec::new()),
            cancel,
            compressed,
        })
    }
}
impl Read for HttpStream {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        loop {
            let size = self.chunk.read(bytes)?;
            if size > 0 {
                return Ok(size);
            }
            match self.receiver.recv_timeout(Duration::from_secs(40)) {
                Ok(Ok(chunk)) => self.chunk = io::Cursor::new(chunk),
                Ok(Err(error)) => return Err(io::Error::other(error)),
                Err(crossbeam_channel::RecvTimeoutError::Disconnected) => return Ok(0),
                Err(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Live PCM reader stalled",
                    ));
                }
            }
        }
    }
}
impl Drop for HttpStream {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn live_source_urls_select_the_live_decoder() {
        use super::super::decoder::is_live_source;
        let id = "0123456789abcdef0123456789abcdef";
        let capability = "a".repeat(64);
        assert!(is_live_source(&format!(
            "http://127.0.0.1:38147/api/playback/live/{id}"
        )));
        assert!(is_live_source(&format!(
            "http://127.0.0.1:49152/{capability}/api/playback/live/{id}?access_token=test"
        )));
        assert!(!is_live_source(
            "http://127.0.0.1:49152/api/providers/qobuz/tracks/1/stream"
        ));
        assert!(!is_live_source(
            "http://127.0.0.1:49152/unrelated/api/playback/live/stream"
        ));
    }
    fn serve(complete: bool, compressed: bool, sample_rate: u32) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let id = "0123456789abcdef0123456789abcdef";
        let mut info = StreamInfo {
            stream_id: id.into(),
            track_id: "fixture".into(),
            generation: 7,
            format: live_pcm::Format { sample_rate, ..Default::default() },
            start_position_seconds: 30.0,
            duration_seconds: 120.0,
            created_at_ms: 0,
            requested_quality: "lossless".into(),
            source_format_verified: false,
        };
        if compressed {
            info.format.codec = "flac".into();
        }
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                let mut chunk = [0; 4096];
                let size = socket.read(&mut chunk).unwrap();
                assert!(size > 0 && request.len() + size <= 16 * 1024);
                request.extend_from_slice(&chunk[..size]);
            }
            let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
            assert!(!request.contains("range:"));
            assert!(request.contains(live_pcm::FLAC_MIME));
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nConnection: close\r\n\r\n",
                if compressed {
                    live_pcm::FLAC_MIME
                } else {
                    live_pcm::MIME
                }
            )
            .unwrap();
            let mut body = info.header().unwrap();
            let pcm = [i32::MIN, i32::MAX, 0, 256]
                .into_iter()
                .flat_map(i32::to_le_bytes)
                .collect::<Vec<_>>();
            if compressed {
                let mut params = CodecParameters::audio(CodecId::new("flac"));
                params.sample_rate = Some(sample_rate);
                params.channels = Some(2);
                params.sample_format = Some(oxideav_core::SampleFormat::S32);
                let mut encoder = oxideav_flac::encoder::make_encoder(&params).unwrap();
                body.extend_from_slice(&encoder.output_params().extradata);
                encoder
                    .send_frame(&Frame::Audio(oxideav_core::AudioFrame {
                        samples: 2,
                        pts: None,
                        data: vec![pcm],
                    }))
                    .unwrap();
                encoder.flush().unwrap();
                body.extend(live_pcm::flac_frame(&encoder.receive_packet().unwrap().data).unwrap());
            } else {
                body.extend(live_pcm::audio_frame(&pcm).unwrap());
            }
            if complete {
                body.extend(live_pcm::end_frame());
            }
            for part in body.chunks(3) {
                socket.write_all(part).unwrap();
            }
            // Finish the response without resetting a connection that still has unread request bytes.
            socket.shutdown(std::net::Shutdown::Write).unwrap();
            let _ = std::io::copy(&mut socket, &mut std::io::sink());
        });
        (format!("http://{address}/api/playback/live/{id}"), thread)
    }
    #[test]
    fn decodes_fragmented_http_without_ranges_and_preserves_capture_precision() {
        for compressed in [false, true] {
            let (url, server) = serve(true, compressed, 48_000);
            let mut live = LivePcm::open(url, 30.0).unwrap();
            assert_eq!(live.info.generation, 7);
            assert_eq!(live.spec().sample_rate, 48_000);
            assert_eq!(live.audio_quality().capture_format.unwrap().sample_rate, 48_000);
            assert_eq!(live.audio_quality().source_format_verified, Some(false));
            assert_eq!(
                live.audio_quality().codec,
                if compressed { "flac" } else { "pcm_s32le" }
            );
            let samples = live.decode_next().unwrap().unwrap();
            assert_eq!(
                samples,
                &[
                    -1.0,
                    f64::from(i32::MAX) / 2147483648.0,
                    0.0,
                    256.0 / 2147483648.0
                ]
            );
            assert!(live.decode_next().unwrap().is_none());
            server.join().unwrap();
        }
    }
    #[test]
    fn native_decoder_reads_live_capture_through_a_bridge_url_without_ranges() {
        let (url, server) = serve(true, false, 44_100);
        let capability = "a".repeat(64);
        let url = url.replace("/api/", &format!("/{capability}/api/"));
        let mut decoder = super::super::decoder::DecodedSource::open_at(url, 30.0).unwrap();
        assert_eq!(decoder.audio_quality().codec, "pcm_s32le");
        assert_eq!(decoder.duration_seconds(), 120.0);
        assert_eq!(decoder.decode_next().unwrap().unwrap().len(), 4);
        assert!(decoder.decode_next().unwrap().is_none());
        server.join().unwrap();
    }
    #[test]
    fn network_eof_cannot_finish_a_partial_track() {
        let (url, server) = serve(false, false, 44_100);
        let mut live = LivePcm::open(url, 30.0).unwrap();
        live.decode_next().unwrap();
        assert!(
            live.decode_next()
                .unwrap_err()
                .contains("Live PCM stream interrupted")
        );
        server.join().unwrap();
    }
}
