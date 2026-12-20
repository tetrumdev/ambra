import { GLView, type ExpoWebGLRenderingContext } from "expo-gl";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, Animated, AppState, Easing, PixelRatio, StyleSheet, View, useWindowDimensions } from "react-native";
import { swirlPalette } from "../../desktop/src/utils/artworkPalette";
import { colors as theme } from "./theme";
import {
  COLOR_TRANSITION_MS,
  SWIRL_EASE_SECONDS,
  SWIRL_NOISE_SEED,
  createNoiseTexture,
  createShader,
  fragmentShaderSource,
  paletteComponents,
  vertexShaderSource,
  type SwirlGL,
} from "../../desktop/src/utils/swirlShader";
import { backdropShader, backdropAlphas } from "./Backdrop";
import { coverPalette, type Palette, type Track } from "./client";

// The field is soft and slow; drawing it this many pixels tall and letting the compositor scale
// it up looks the same as full resolution for a fraction of the GPU time.
const RENDER_HEIGHT = 720;
// The field drifts slowly, so 30 frames a second looks the same as 120 on a ProMotion screen.
// Its draw calls run on the JS thread, which also handles touches; half the frames, half the cost.
const MIN_FRAME_INTERVAL_MS = 1000 / 30 - 2;
const black = { colors: [theme.pure, theme.pure, theme.pure, theme.pure], weights: [1, 0, 0, 0] };
const mobileFragmentShader = fragmentShaderSource.replace("void main()", "void swirlMain()") + backdropShader;
/** Desktop's eased color mix (smoothstep) as a curve. */
const fadeEasing = Easing.bezier(1 / 3, 0, 2 / 3, 1);

/** True while a swipe is skipping songs: the field holds still so the JS thread is left to the swipe. */
let held = false;
const wakers = new Set<() => void>();
export function holdSwirl(value: boolean) {
  if (held === value) return;
  held = value;
  if (!value) wakers.forEach(wake => wake());
}

type Motion = { playing: boolean; reduced: boolean; still: boolean };
type Journey = { seed: number | null; seconds: number; speed: number; updatedAt: number };
type Waker = { wake: () => void; halt: () => void };

/** The desktop bigscreen's swirl (desktop/src/utils/swirlShader.ts), colored from the cover. */
export function Swirl({ track, playing, darkened = false, still = false, instant = false }: {
  track: Track | null;
  playing: boolean;
  /**
   * Draws nothing more (only a new palette, once) while true: a full-screen shader drawn every
   * frame took the GPU from whatever else was moving, like the player opening and closing.
   */
  still?: boolean;
  /** Lays the backdrop over the field, so white controls read against any cover. */
  darkened?: boolean;
  /** A new palette swaps in without fading (nobody is looking). */
  instant?: boolean;
}) {
  const [palette, setPalette] = useState<Palette>(black);
  const provider = track?.provider;
  const nativeCover = track?.nativeCover;
  const artwork = track?.cover;
  const trackId = track?.globalId;
  useEffect(() => {
    if (!provider) return;
    let cancelled = false;
    void coverPalette(provider, nativeCover ?? null, artwork).then(next => {
      if (!cancelled) setPalette(next ? swirlPalette(next) : black);
    });
    return () => { cancelled = true; };
  }, [provider, nativeCover, artwork, trackId]);

  const colors = provider ? palette : black;
  const alphas = useMemo(() => darkened ? backdropAlphas(colors.colors, colors.weights) : [0, 0, 0, 0], [colors, darkened]);
  const target = useMemo(() => [...paletteComponents(colors.colors, colors.weights), ...alphas], [colors, alphas]);

  const motion = useRef<Motion>({ playing: playing && !!track, reduced: false, still });
  const journey = useRef<Journey>({ seed: null, seconds: 0, speed: playing && track ? 1 : 0, updatedAt: 0 });
  const [layers] = useState(() => new Set<Waker>());
  useEffect(() => {
    const wake = () => layers.forEach(layer => layer.wake());
    wakers.add(wake);
    return () => { wakers.delete(wake); };
  }, [layers]);
  useEffect(() => {
    motion.current.playing = playing && !!track;
    motion.current.still = still;
    layers.forEach(layer => still ? layer.halt() : layer.wake());
  }, [playing, track, darkened, still, layers]);

  // A new palette is drawn on the hidden one of two fields, which the native driver then fades in.
  // A song change keeps the JS thread busy, and mixing the colors frame by frame there stuttered.
  const [fade, setFade] = useState(() => ({ faces: [target, target], drawn: [null, null] as (number[] | null)[], front: 0, fading: false }));
  const [opacity] = useState(() => new Animated.Value(0));
  const instantRef = useRef(instant);
  instantRef.current = instant;
  if (!fade.fading && fade.faces[fade.front] !== target) {
    const back = 1 - fade.front;
    if (fade.faces[back] !== target) setFade({ ...fade, faces: fade.faces.map((face, index) => index === back ? target : face) });
    else if (fade.drawn[back] === target) setFade({ ...fade, fading: true });
  }
  const shown = useCallback((index: number, drawn: number[]) => {
    setFade(state => state.drawn[index] === drawn ? state : { ...state, drawn: state.drawn.map((face, at) => at === index ? drawn : face) });
  }, []);
  useEffect(() => {
    if (!fade.fading) return;
    const back = 1 - fade.front;
    const animation = Animated.timing(opacity, { toValue: back, duration: instantRef.current ? 0 : COLOR_TRANSITION_MS, easing: fadeEasing, useNativeDriver: true });
    animation.start(({ finished }) => { if (finished) setFade(state => ({ ...state, front: back, fading: false })); });
    return () => animation.stop();
  }, [fade.fading, fade.front, opacity]);

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(reduced => { motion.current.reduced = reduced; });
    const reduceMotion = AccessibilityInfo.addEventListener("reduceMotionChanged", reduced => { motion.current.reduced = reduced; });
    const appState = AppState.addEventListener("change", state => {
      layers.forEach(layer => state === "active" ? layer.wake() : layer.halt());
    });
    return () => {
      reduceMotion.remove();
      appState.remove();
    };
  }, [layers]);

  const layer = (index: number) => <SwirlLayer index={index} colors={fade.faces[index]} live={fade.fading || fade.front === index} {...{ motion, journey, layers, shown }} />;
  return (
    <View collapsable={false} style={[StyleSheet.absoluteFill, { backgroundColor: theme.base }]} pointerEvents="none">
      {layer(0)}
      <Animated.View style={[StyleSheet.absoluteFill, { opacity }]}>{layer(1)}</Animated.View>
    </View>
  );
}

/** One field drawn in fixed colors; it keeps drawing only while it can be seen. */
function SwirlLayer({ index, colors, live, motion, journey, layers, shown }: {
  index: number; colors: number[]; live: boolean;
  motion: RefObject<Motion>; journey: RefObject<Journey>; layers: Set<Waker>;
  shown: (index: number, colors: number[]) => void;
}) {
  const { width, height } = useWindowDimensions();
  const scale = Math.max(1, (height * PixelRatio.get()) / RENDER_HEIGHT);
  const props = useRef({ colors, live });
  const handle = useRef<Waker>({ wake: () => {}, halt: () => {} });
  const stop = useRef(() => {});
  useEffect(() => {
    props.current = { colors, live };
    handle.current.wake();
  }, [colors, live]);
  useEffect(() => {
    const layer = { wake: () => handle.current.wake(), halt: () => handle.current.halt() };
    layers.add(layer);
    return () => { layers.delete(layer); stop.current(); };
  }, [layers]);

  const onContextCreate = (gl: ExpoWebGLRenderingContext) => {
    stop.current();
    const context = gl as unknown as SwirlGL;
    // Match the browser renderer's fixed shader dithering across GPU backends.
    gl.disable(gl.DITHER);
    const vertex = createShader(context, gl.VERTEX_SHADER, vertexShaderSource);
    const fragment = createShader(context, gl.FRAGMENT_SHADER, mobileFragmentShader);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) return;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn("Could not link the swirl shader:", gl.getProgramInfoLog(program));
      return;
    }
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const travel = journey.current;
    travel.seed ??= SWIRL_NOISE_SEED;
    createNoiseTexture(context, travel.seed);
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    const u = {
      resolution: uniform("u_resolution"),
      time: uniform("u_time"),
      noise: uniform("u_noise"),
      colors: uniform("u_colors[0]"),
      bias: uniform("u_bias"),
      backdrop: uniform("u_backdrop"),
    };
    gl.uniform1i(u.noise, 0);

    const bufferWidth = gl.drawingBufferWidth;
    const bufferHeight = gl.drawingBufferHeight;
    let disposed = false;
    let lastDrawnAt = -Infinity;
    let drawn: number[] | null = null;
    let frame = 0;
    // Reused every frame. The frame's state is all set again each time: expo-gl's presenting a
    // frame isn't promised to leave it alone, and these few calls cost nothing beside the draw.
    const colorsArray = new Float32Array(12);
    const biasArray = new Float32Array(4);
    const backdropArray = new Float32Array(4);

    let wait: ReturnType<typeof setTimeout> | undefined;
    // Sleeps until the next frame is due, rather than waking the JS thread at every display refresh.
    const next = () => {
      const delay = MIN_FRAME_INTERVAL_MS - (performance.now() - lastDrawnAt);
      if (delay <= 4) { frame = requestAnimationFrame(draw); return; }
      frame = -1;
      wait = setTimeout(() => { wait = undefined; frame = requestAnimationFrame(draw); }, delay);
    };
    const halt = () => {
      clearTimeout(wait);
      wait = undefined;
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const draw = () => {
      frame = 0;
      // iOS forbids submitting GPU work while the app is inactive or locked.
      if (disposed || AppState.currentState !== "active") return;
      const now = performance.now();
      const { colors: palette, live: visible } = props.current;
      const swirlTarget = motion.current.playing ? 1 : 0;
      const moving = visible && !held && !motion.current.still && (travel.speed > 0 || swirlTarget > 0);
      if (drawn === palette && !moving) return;
      if (drawn === palette && now - lastDrawnAt < MIN_FRAME_INTERVAL_MS) {
        next();
        return;
      }
      lastDrawnAt = now;

      for (let at = 0; at < 12; at++) colorsArray[at] = palette[at];
      for (let at = 0; at < 4; at++) {
        biasArray[at] = palette[12 + at];
        backdropArray[at] = palette[palette.length - 4 + at];
      }
      gl.viewport(0, 0, bufferWidth, bufferHeight);
      gl.uniform2f(u.resolution, bufferWidth, bufferHeight);
      gl.uniform3fv(u.colors, colorsArray);
      gl.uniform4fv(u.bias, biasArray);
      gl.uniform4fv(u.backdrop, backdropArray);

      // The swirl drifts to a stop on pause and gathers pace again on play, never freezing mid-motion.
      // Both fields advance one shared journey by the time since either last did.
      const elapsed = Math.min(0.1, Math.max(0, (now - travel.updatedAt) / 1000));
      travel.updatedAt = now;
      if (motion.current.reduced) travel.speed = swirlTarget;
      else {
        travel.speed += (swirlTarget - travel.speed) * (1 - Math.exp(-elapsed / SWIRL_EASE_SECONDS));
        if (Math.abs(swirlTarget - travel.speed) < 0.002) travel.speed = swirlTarget;
      }
      travel.seconds += elapsed * travel.speed;
      gl.uniform1f(u.time, travel.seconds);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.endFrameEXP();
      if (drawn !== palette) {
        drawn = palette;
        shown(index, palette);
      }

      if (moving || drawn !== props.current.colors) next();
    };
    handle.current = {
      wake: () => {
        if (disposed || frame) return;
        // After a rest, the journey picks up from now rather than counting the idle time.
        if (performance.now() - travel.updatedAt > 100) travel.updatedAt = performance.now();
        frame = requestAnimationFrame(draw);
      },
      halt,
    };
    stop.current = () => {
      disposed = true;
      halt();
    };
    handle.current.wake();
  };

  return (
    <GLView
      key={`${width}x${height}`}
      msaaSamples={0}
      onContextCreate={onContextCreate}
      style={{
        position: "absolute",
        width: width / scale,
        height: height / scale,
        left: (width - width / scale) / 2,
        top: (height - height / scale) / 2,
        transform: [{ scale }],
      }}
    />
  );
}
