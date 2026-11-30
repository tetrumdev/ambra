// Web preview only (metro.config.js): React Native APIs react-native-web lacks.
import { useRef } from "react";
import { Animated } from "react-native-web";

export * from "react-native-web";

export function useAnimatedValue(initialValue, config) {
  const value = useRef(null);
  if (!value.current) value.current = new Animated.Value(initialValue, config);
  return value.current;
}
