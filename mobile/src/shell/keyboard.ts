import { useEffect, useState } from "react";
import { Keyboard, Platform, TextInput, type GestureResponderEvent } from "react-native";
import { Easing, useAnimatedKeyboard, useDerivedValue, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";

/** The keyboard is up, or on its way. */
let up = false;
let dismissedAt = 0;
Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", () => { up = true; });
Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", () => { up = false; });

/** The `nativeID` of a field's own controls, which work while it's typed in. */
export const TYPING_CONTROLS = "typing-controls";

/**
 * For the app's root, before anything in it sees a touch: with the keyboard up, a touch anywhere but
 * a field or its own controls only puts the keyboard away. Lists still scroll with it.
 */
export function catchForKeyboard(event: GestureResponderEvent) {
  if (!up || !TextInput.State.currentlyFocusedInput() || typeof event.target !== "object") return false;
  for (let node: Pick<Element, "id" | "tagName" | "parentElement"> | null = event.target as unknown as Element; node; node = node.parentElement) {
    if (node.tagName === "RN:TextInput" || node.id === TYPING_CONTROLS) return false;
  }
  dismissedAt = Date.now();
  Keyboard.dismiss();
  return true;
}

/** A touch landing now is the keyboard's (`catchForKeyboard`): for gestures that the root's catch doesn't reach. */
export const keyboardTakesTouch = () => up || Date.now() - dismissedAt < 100;

/** How tall the keyboard stands, for controls that ride on it, in step with it both ways. */
export function useKeyboardHeight() {
  const { height } = useAnimatedKeyboard();
  /** iOS: run here from the keyboard's own events. Measured, it came frames late, and dropped what rides on it as each rise ended. */
  const run = useSharedValue(0);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const hide = Keyboard.addListener("keyboardWillHide", ({ duration }) => {
      scheduleOnUI((ms: number) => {
        "worklet";
        run.set(withTiming(0, { duration: ms, easing: Easing.out(Easing.cubic) }));
      }, duration);
    });
    const show = Keyboard.addListener("keyboardWillShow", ({ duration, endCoordinates }) => {
      scheduleOnUI((to: number, moves: boolean) => {
        "worklet";
        // The system keyboard's own curve, a touch quicker so what rides stays ahead of it.
        run.set(moves ? withTiming(to, { duration: 250, easing: Easing.out(Easing.exp) }) : to);
      }, endCoordinates.height, duration > 0);
    });
    return () => { hide.remove(); show.remove(); };
  }, [run]);
  return useDerivedValue(() => Platform.OS === "ios" ? run.get() : height.get());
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
