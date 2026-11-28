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

  public func definition() -> ModuleDefinition {
    Name("AmbraSync")

    // Seeks exactly to `position` and prepares playback there, paused, so the start costs nothing.
    AsyncFunction("prepare") { (player: AudioPlayer, position: Double, promise: Promise) in
      let av = player.ref
      av.pause()
      Self.seekAndPreroll(av, to: position) { promise.resolve(nil) }
    }.runOnQueue(.main)

    // Plays at `rate` with song position `position` heard `delayMs` from now on the host clock.
    // Getting there may take longer than that; then it starts as soon as it can, that much
    // further into the song, so it is still on the timeline. Resolves once the start is set.
    AsyncFunction("startAt") { (player: AudioPlayer, position: Double, delayMs: Double, rate: Double, promise: Promise) in
      let av = player.ref
      let clock = CMClockGetHostTimeClock()
      let asked = CMClockGetTime(clock)
      let target = CMTimeAdd(asked, CMTime(seconds: max(0, delayMs) / 1000, preferredTimescale: Self.nanos))
      let start = {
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
        promise.resolve(["lateMs": late * 1000, "prepareMs": prepared * 1000, "startsInMs": CMTimeGetSeconds(CMTimeSubtract(at, now)) * 1000])
        // Once playing it may wait out a stall again rather than play through a gap.
        DispatchQueue.main.asyncAfter(deadline: .now() + CMTimeGetSeconds(CMTimeSubtract(at, now)) + 0.5) {
          av.automaticallyWaitsToMinimizeStalling = true
        }
      }
      // Already prepared there (prepare above, or the last start): only the start is left.
      if av.rate == 0, abs(CMTimeGetSeconds(av.currentTime()) - position) < 0.005, av.currentItem?.status == .readyToPlay {
        av.preroll(atRate: Float(rate)) { _ in start() }
        return
      }
      av.pause()
      Self.seekAndPreroll(av, to: position, rate: Float(rate), then: start)
    }.runOnQueue(.main)
  }

  private static func seekAndPreroll(_ av: AVPlayer, to position: Double, rate: Float = 1, then done: @escaping () -> Void) {
    av.seek(to: CMTime(seconds: max(0, position), preferredTimescale: nanos), toleranceBefore: .zero, toleranceAfter: .zero) { _ in
      DispatchQueue.main.async {
        guard av.currentItem?.status == .readyToPlay, av.rate == 0 else { done(); return }
        av.preroll(atRate: rate) { _ in DispatchQueue.main.async(execute: done) }
      }
    }
  }
}
