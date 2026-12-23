import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { Easing, useAnimatedKeyboard, useDerivedValue, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";

/** How tall the keyboard stands, for controls that ride on it, in step with it both ways. */
export function useKeyboardHeight() {
  const { height } = useAnimatedKeyboard();
  const dismissing = useSharedValue<number | null>(null);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    // Reanimated can skip intermediate heights on iOS dismissal. Start the
    // descent on willHide, while its current position and the keyboard's duration are known.
    const hide = Keyboard.addListener("keyboardWillHide", ({ duration }) => {
      scheduleOnUI((ms: number) => {
        "worklet";
        dismissing.set(dismissing.get() ?? height.get());
        dismissing.set(withTiming(0, { duration: ms, easing: Easing.out(Easing.cubic) }));
      }, duration);
    });
    const show = Keyboard.addListener("keyboardWillShow", () => dismissing.set(null));
    return () => { hide.remove(); show.remove(); };
  }, [dismissing, height]);
  return useDerivedValue(() => dismissing.get() ?? height.get());
}

/** How tall the keyboard is once it's up, and 0 without it: for a list's end, which needn't follow every frame. */
export function useKeyboardShown() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", event => setHeight(event.endCoordinates.height));
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setHeight(0));
    return () => { show.remove(); hide.remove(); };
  }, []);
  return height;
}
