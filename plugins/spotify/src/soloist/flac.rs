use super::{Error, ErrorCode};
use crate::live_pcm;
use oxideav_core::{AudioFrame, CodecId, CodecParameters, Encoder, Frame, SampleFormat};

pub struct Encoder32(Box<dyn Encoder>);

impl Encoder32 {
    pub fn new(sample_rate: u32) -> Result<Self, Error> {
        let mut params = CodecParameters::audio(CodecId::new("flac"));
        params.sample_rate = Some(sample_rate);
        params.channels = Some(2);
        params.sample_format = Some(SampleFormat::S32);
        oxideav_flac::encoder::make_encoder(&params)
            .map(Self)
            .map_err(encoding_failed)
    }

    pub fn streaminfo(&self) -> Result<&[u8; live_pcm::FLAC_STREAMINFO_BYTES], Error> {
        self.0
            .output_params()
            .extradata
            .as_slice()
            .try_into()
            .map_err(encoding_failed)
    }

    pub fn push(&mut self, pcm: Vec<u8>) -> Result<Option<Vec<u8>>, Error> {
        self.0
            .send_frame(&Frame::Audio(AudioFrame {
                samples: (pcm.len() / live_pcm::FRAME_BYTES) as u32,
                pts: None,
                data: vec![pcm],
            }))
            .map_err(encoding_failed)?;
        self.packet()
    }

    pub fn finish(&mut self) -> Result<Option<Vec<u8>>, Error> {
        self.0.flush().map_err(encoding_failed)?;
        self.packet()
    }

    fn packet(&mut self) -> Result<Option<Vec<u8>>, Error> {
        match self.0.receive_packet() {
            Ok(packet) => live_pcm::flac_frame(&packet.data)
                .map(Some)
                .map_err(encoding_failed),
            Err(oxideav_core::Error::NeedMore) => Ok(None),
            Err(error) => Err(encoding_failed(error)),
        }
    }
}

fn encoding_failed(_: impl std::fmt::Display) -> Error {
    Error::new(
        ErrorCode::StreamInterrupted,
        "Could not encode live audio as FLAC",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxideav_core::{Packet, TimeBase};

    #[test]
    fn live_flac_round_trips_full_precision_and_partial_tail() {
        for sample_rate in [44_100, 48_000, 96_000, 384_000] {
            let mut encoder = Encoder32::new(sample_rate).unwrap();
            let mut params = CodecParameters::audio(CodecId::new("flac"));
            params.extradata = encoder.streaminfo().unwrap().to_vec();
            assert_eq!(params.extradata.len(), live_pcm::FLAC_STREAMINFO_BYTES);
            assert_eq!(
                oxideav_flac::metadata::StreamInfo::parse(&params.extradata[4..])
                    .unwrap()
                    .sample_rate,
                sample_rate
            );
            let mut decoder = oxideav_flac::decoder::make_decoder(&params).unwrap();
            let pcm: Vec<_> = (0..4096_i32)
                .flat_map(|n| [n * 500_000, i32::MIN + n * 500_000])
                .flat_map(i32::to_le_bytes)
                .collect();
            let compressed = encoder.push(pcm.clone()).unwrap().unwrap();
            assert!(compressed.len() < pcm.len() / 2);
            let tail: Vec<_> = [i32::MAX, i32::MIN, -1, 1, 101, 0, 32, -31]
                .into_iter()
                .flat_map(i32::to_le_bytes)
                .collect();
            assert!(encoder.push(tail.clone()).unwrap().is_none());
            let final_packet = encoder.finish().unwrap().unwrap();
            for (bytes, expected) in [(compressed, pcm), (final_packet, tail)] {
                let mut reader = bytes.as_slice();
                let data = live_pcm::read_frame(&mut reader, true).unwrap().unwrap();
                assert!(reader.is_empty());
                decoder
                    .send_packet(&Packet::new(0, TimeBase::new(1, sample_rate as i64), data))
                    .unwrap();
                let Frame::Audio(frame) = decoder.receive_frame().unwrap() else {
                    panic!("expected audio")
                };
                assert_eq!(frame.data[0], expected);
            }
        }
    }
}
