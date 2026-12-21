import AVFoundation
import AVKit
import ExpoModulesCore
import UIKit

/// iOS's AirPlay and Bluetooth picker, so headphones that joined another device can be pulled
/// back to the phone without a trip to Control Center.
public class AmbraRoutePickerModule: Module {
  private var routeObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("AmbraRoutePicker")
    Events("onRouteChange")

    Function("outputName") { () -> String? in
      AVAudioSession.sharedInstance().currentRoute.outputs.first { port in
        switch port.portType {
        case .airPlay, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: return true
        default: return false
        }
      }?.portName
    }

    OnStartObserving {
      self.routeObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onRouteChange")
      }
    }
    OnStopObserving { self.stopObservingRoute() }
    OnDestroy { self.stopObservingRoute() }

    View(AmbraRoutePickerView.self) {
      Prop("tint") { (view: AmbraRoutePickerView, color: UIColor) in
        view.picker.tintColor = color
      }
      Prop("activeTint") { (view: AmbraRoutePickerView, color: UIColor) in
        view.picker.activeTintColor = color
      }
    }
  }

  private func stopObservingRoute() {
    if let observer = routeObserver { NotificationCenter.default.removeObserver(observer) }
    routeObserver = nil
  }
}

final class AmbraRoutePickerView: ExpoView {
  let picker = AVRoutePickerView()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    picker.prioritizesVideoDevices = false
    addSubview(picker)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    picker.frame = bounds
  }
}
