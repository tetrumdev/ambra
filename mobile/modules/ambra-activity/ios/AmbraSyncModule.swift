import AVFoundation
import ExpoAudio
import ExpoModulesCore

/// Starts a phone in a synced group on the exact moment, with AVPlayer's own synchronized start
/// (preroll, then setRate(_:time:atHostTime:)), which expo-audio doesn't offer. A plain play()
/// only begins loading the audio pipeline when called, which made the phone start ~400 ms late,
/// and a plain seek resumes a few hundred ms after it says it has landed.
/// The player stays expo-audio's; only how it starts from a position is taken over.
public class AmbraSyncModule: Module {
  private static let nanos: CMTimeScale = 1_000_000_000
  /// Audio downloaded past the start before the player is ready: started with less, it ran dry
  /// within a second and stopped, mid-song most of all, where nothing had been read ahead.
  private static let bufferedAhead = 4.0
  /// Not waited for longer than this; a slow connection then starts with what it has.
  private static let bufferWaitLimit = 8.0
  /// The latest start asked of each player (main queue only): an earlier one still preparing
  /// gives way rather than start the player over it.
  private var latestStart: [ObjectIdentifier: Int] = [:]

  public func definition() -> ModuleDefinition {
    Name("AmbraSync")

    // Seeks exactly to `position` and prepares playback there, paused, so the start costs nothing.
    AsyncFunction("prepare") { (player: AudioPlayer, position: Double, promise: Promise) in
      let av = player.ref
      av.pause()
      Self.seekAndPreroll(av, to: position) { promise.resolve(nil) }
    }.runOnQueue(.main)

    // Now on the host clock (ms), read on the JS thread so JS can name host times exactly.
    Function("hostTimeMs") { () -> Double in CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) * 1000 }

    // Plays at `rate` with song position `position` heard at `atHostMs` on the host clock: an
    // absolute time, so the wait for the main queue doesn't make the start late. Getting there
    // may take longer; then it starts as soon as it can, that much further into the song, so it
    // is still on the timeline. Resolves once the start is set.
    AsyncFunction("startAt") { (player: AudioPlayer, position: Double, atHostMs: Double, rate: Double, promise: Promise) in
      let av = player.ref
      let clock = CMClockGetHostTimeClock()
      let asked = CMClockGetTime(clock)
      let key = ObjectIdentifier(av)
      let request = (self.latestStart[key] ?? 0) + 1
      self.latestStart[key] = request
      // The song it was asked for: a gapless move on to the next song while preparing ends it too.
      let item = av.currentItem
      // Already past, the start goes that much further into the song too.
      let target = CMTime(seconds: atHostMs / 1000, preferredTimescale: Self.nanos)
      let start = {
        guard self.latestStart[key] == request, av.currentItem === item else {
          promise.reject("ERR_SUPERSEDED", "A newer start replaced this one.")
          return
        }
        // AVPlayer throws on a synchronized start without a song in it.
        guard av.currentItem?.status == .readyToPlay else {
          promise.reject("ERR_NOT_READY", "The song isn't ready to start in step.")
          return
        }
        let now = CMClockGetTime(clock)
        let at = CMTimeMaximum(target, CMTimeAdd(now, CMTime(seconds: 0.03, preferredTimescale: Self.nanos)))
        let late = CMTimeGetSeconds(CMTimeSubtract(at, target))
        // A synchronized start needs the player not to wait for buffers of its own accord.
        av.automaticallyWaitsToMinimizeStalling = false
        av.setRate(Float(rate), time: CMTime(seconds: position + late, preferredTimescale: Self.nanos), atHostTime: at)
        let prepared = CMTimeGetSeconds(CMTimeSubtract(now, asked))
        promise.resolve([
          "lateMs": late * 1000, "prepareMs": prepared * 1000, "startsInMs": CMTimeGetSeconds(CMTimeSubtract(at, now)) * 1000,
          "outputLatencyMs": Self.outputLatencyMs(),
        ])
        // Once it has started it waits out a stall again, rather than stopping.
        DispatchQueue.main.asyncAfter(deadline: .now() + CMTimeGetSeconds(CMTimeSubtract(at, now)) + 0.05) {
          av.automaticallyWaitsToMinimizeStalling = true
        }
      }
      // Already prepared there (prepare above, or the last start): only the start is left.
      if av.rate == 0, abs(CMTimeGetSeconds(av.currentTime()) - position) < 0.005, av.currentItem?.status == .readyToPlay {
        Self.whenBuffered(av, from: position) { av.preroll(atRate: Float(rate)) { _ in DispatchQueue.main.async(execute: start) } }
        return
      }
      av.pause()
      Self.seekAndPreroll(av, to: position, rate: Float(rate), then: start)
    }.runOnQueue(.main)

    // What the phone's audio route adds between the player and the ear (Bluetooth most of all).
    Function("outputLatencyMs") { () -> Double in Self.outputLatencyMs() }
  }

  private static func outputLatencyMs() -> Double {
    let session = AVAudioSession.sharedInstance()
    return (session.outputLatency + session.ioBufferDuration) * 1000
  }

  /// Calls `done` once `bufferedAhead` seconds from `position` (or the rest of the song) are loaded.
  private static func whenBuffered(_ av: AVPlayer, from position: Double, then done: @escaping () -> Void) {
    let deadline = Date().addingTimeInterval(bufferWaitLimit)
    func check() {
      guard let item = av.currentItem else { done(); return }
      let duration = CMTimeGetSeconds(item.duration)
      let wanted = min(position + bufferedAhead, duration.isFinite ? duration : .infinity)
      let loaded = item.loadedTimeRanges.map(\.timeRangeValue).contains { range in
        CMTimeGetSeconds(range.start) <= position + 0.05 && CMTimeGetSeconds(CMTimeRangeGetEnd(range)) >= wanted - 0.05
      }
      if loaded || item.isPlaybackBufferFull || Date() >= deadline { done(); return }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: check)
    }
    check()
  }

  private static func seekAndPreroll(_ av: AVPlayer, to position: Double, rate: Float = 1, then done: @escaping () -> Void) {
    av.seek(to: CMTime(seconds: max(0, position), preferredTimescale: nanos), toleranceBefore: .zero, toleranceAfter: .zero) { _ in
      DispatchQueue.main.async {
        guard av.currentItem?.status == .readyToPlay, av.rate == 0 else { done(); return }
        whenBuffered(av, from: position) { av.preroll(atRate: rate) { _ in DispatchQueue.main.async(execute: done) } }
      }
    }
  }
}
