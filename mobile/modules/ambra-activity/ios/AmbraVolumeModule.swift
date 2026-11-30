import AVFoundation
import ExpoModulesCore
import MediaPlayer
import UIKit

/// The phone's system volume, the one its buttons set, so the app's volume slider moves it too.
/// iOS lets apps change it only through the system volume slider, kept here off screen; while it
/// is in a window, iOS also doesn't show its volume overlay, so it's there only while the app's
/// own slider for this phone is on screen.
public class AmbraVolumeModule: Module {
  private var volumeView: MPVolumeView?
  private var watching: NSKeyValueObservation?
  /// The app's own slider is on screen, so the system slider stays in the window.
  private var shown = false

  public func definition() -> ModuleDefinition {
    Name("AmbraVolume")
    Events("onChange")

    // The buttons, Control Center or the app itself moved it: the app's slider follows.
    OnStartObserving {
      self.watching = AVAudioSession.sharedInstance().observe(\.outputVolume, options: [.new]) { [weak self] session, _ in
        self?.sendEvent("onChange", ["volume": Double(session.outputVolume)])
      }
    }
    OnStopObserving {
      self.watching?.invalidate()
      self.watching = nil
    }

    Function("get") { () -> Double in
      Double(AVAudioSession.sharedInstance().outputVolume)
    }

    // The app's slider came into view (true) or left it (false).
    AsyncFunction("showSlider") { (shown: Bool) in
      self.shown = shown
      if shown { _ = self.attached() } else { self.volumeView?.removeFromSuperview() }
    }.runOnQueue(.main)

    AsyncFunction("set") { (volume: Double) in
      let view = self.attached()
      guard let slider = view.subviews.compactMap({ $0 as? UISlider }).first else { return }
      slider.setValue(Float(min(1, max(0, volume))), animated: false)
      slider.sendActions(for: .valueChanged)
      // Left in the window, it would hide iOS's overlay for the buttons from then on.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        if !self.shown { self.volumeView?.removeFromSuperview() }
      }
    }.runOnQueue(.main)
  }

  private func attached() -> MPVolumeView {
    let view = self.volumeView ?? MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
    self.volumeView = view
    if view.superview == nil {
      let window = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow } }
        .first
      window?.addSubview(view)
      view.layoutIfNeeded()
    }
    return view
  }
}
