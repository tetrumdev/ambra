import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useWindowDimensions, type LayoutChangeEvent, type ViewProps } from "react-native";
import Animated, { useAnimatedRef, useAnimatedStyle, useScrollOffset, useSharedValue, type SharedValue } from "react-native-reanimated";
import { useLag } from "./fluid";

type Fluid = { lag: SharedValue<number>; anchor: SharedValue<number>; reach: number };
const FluidListContext = createContext<Fluid | null>(null);

/** Of how far a soft list would trail its scroll, how much its rows show, and the most any strays (points). */
const TRAIL = 0.3;
const MOST = 24;

/**
 * A list whose rows ride its scroll like a soft body: the row under the finger moves with it,
 * rows further away trail a beat behind, the furthest the most, and all jiggle back into line
 * when the list stops. It runs on the UI thread from the list's own scroll events.
 * Hand the list to `attach` from its ref, give it `CellRendererComponent={FluidCell}`, and wrap
 * it in `wrap`.
 */
export function useFluidList() {
  const { height } = useWindowDimensions();
  const scrollRef = useAnimatedRef();
  const scroll = useScrollOffset(scrollRef);
  const lag = useLag(scroll);
  // Where in the list (content points) the last touch landed: the rows there hold to the finger.
  const anchor = useSharedValue(0);
  const attach = useCallback((node: unknown) => { (scrollRef as unknown as (node: unknown) => void)(node); }, [scrollRef]);
  const value = useMemo(() => ({ lag, anchor, reach: height * 0.6 }), [lag, anchor, height]);
  const wrap = useCallback((children: ReactNode) => <FluidListContext.Provider value={value}>{children}</FluidListContext.Provider>, [value]);
  return { attach, wrap };
}

/** A list's cell (`CellRendererComponent`) that trails the scroll by its distance from the finger; see `useFluidList`. */
export function FluidCell({ style, onLayout, onFocusCapture, onTouchStart, children }: ViewProps & { children?: ReactNode }) {
  const fluid = useContext(FluidListContext);
  const top = useSharedValue(0);
  const height = useSharedValue(0);
  const animated = useAnimatedStyle(() => {
    if (!fluid) return {};
    const middle = top.get() + height.get() / 2;
    const far = Math.min(1, Math.abs(middle - fluid.anchor.get()) / Math.max(1, fluid.reach));
    // Behind the scroll: lower while the list moves up, higher while it moves down.
    const shift = -fluid.lag.get() * TRAIL * far;
    return { transform: [{ translateY: Math.max(-MOST, Math.min(MOST, shift)) }] };
  });
  return (
    <Animated.View
      onFocusCapture={onFocusCapture}
      style={[style, animated]}
      onLayout={(event: LayoutChangeEvent) => { top.set(event.nativeEvent.layout.y); height.set(event.nativeEvent.layout.height); onLayout?.(event); }}
      onTouchStart={event => { fluid?.anchor.set(top.get() + height.get() / 2); onTouchStart?.(event); }}
    >
      {children}
    </Animated.View>
  );
}
