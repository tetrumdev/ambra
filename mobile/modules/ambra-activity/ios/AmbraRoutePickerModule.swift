import AVKit
import ExpoModulesCore
import UIKit

/// iOS's AirPlay and Bluetooth picker, so headphones that joined another device can be pulled
/// back to the phone without a trip to Control Center.
public class AmbraRoutePickerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AmbraRoutePicker")
    View(AmbraRoutePickerView.self) {
      Prop("tint") { (view: AmbraRoutePickerView, color: UIColor) in
        view.picker.tintColor = color
      }
      Prop("activeTint") { (view: AmbraRoutePickerView, color: UIColor) in
        view.picker.activeTintColor = color
      }
    }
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
