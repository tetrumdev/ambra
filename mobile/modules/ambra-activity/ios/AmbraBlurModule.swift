import ExpoModulesCore
import QuartzCore
import UIKit

/// Blurs lyric lines away from the sung one. React Native only draws `filter: blur` on iOS behind a
/// SwiftUI wrapper that is off by default and re-parents the view whenever the blur comes and goes.
public class AmbraBlurModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AmbraBlur")
    View(AmbraBlurView.self) {
      Prop("radius") { (view: AmbraBlurView, radius: Double) in
        view.radius = radius
      }
    }
  }
}

/// Core Animation's Gaussian filter on this view's own layer: one GPU pass over its children, with no
/// change to the view tree, so moving a line between blur steps costs one property write.
final class AmbraBlurView: ExpoView {
  // Core Animation's filter class isn't public; without it lines are simply drawn sharp.
  private static let filterClass = NSClassFromString("CAFilter") as? NSObject.Type

  var radius: Double = 0 {
    didSet {
      guard radius != oldValue else { return }
      guard radius > 0,
            let type = Self.filterClass,
            let filter = type.perform(NSSelectorFromString("filterWithType:"), with: "gaussianBlur")?.takeUnretainedValue() as? NSObject
      else {
        layer.filters = nil
        return
      }
      filter.setValue(radius, forKey: "inputRadius")
      // Not `inputNormalizeEdges`: it fills the whole line's box with the blurred clear space around
      // the words, a dark slab behind each line.
      matchScreenScale()
      layer.filters = [filter]
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    matchScreenScale()
  }

  /// A filtered layer is drawn offscreen at its rasterization scale, 1 by default: on a 3x screen
  /// every point of a blurred line came out as one blocky pixel.
  private func matchScreenScale() {
    layer.rasterizationScale = window?.screen.scale ?? UIScreen.main.scale
  }
}
