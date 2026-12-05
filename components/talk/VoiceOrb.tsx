/**
 * Talk's voice orb: a liquid, wireframed sphere whose outline ripples with
 * whoever is talking. SVG + Reanimated only (no Skia), so it ships over the air.
 *
 * Layers, back to front:
 *   glow  ·  particle ring  ·  tick ring  ·  core (gradient blob, inner swirl,
 *   contour + meridian mesh clipped to the blob, glass highlight, rim)
 *
 * Everything moving is driven on the UI thread by one frame clock whose speed
 * follows the mode, so changing mode never jumps the animation.
 */
import { useEffect, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, {
  Circle,
  ClipPath,
  Defs,
  Ellipse,
  G,
  LinearGradient,
  Path,
  RadialGradient,
  Stop,
} from 'react-native-svg';

export type OrbMode = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

const AnimatedPath = Animated.createAnimatedComponent(Path);
const AnimatedEllipse = Animated.createAnimatedComponent(Ellipse);

/**
 * Per mode: resting ripple, how much the voice adds, swirl speed, brightness,
 * plus two signals that read without any text:
 *  - breathe: a slow in-and-out pulse of the whole orb (connecting: "getting ready")
 *  - comet:   a bright arc racing round the dial (thinking: "working on it")
 * Listening and speaking stay steady and follow the voice instead.
 */
const MODE: Record<
  OrbMode,
  { amp: number; gain: number; speed: number; glow: number; breathe: number; comet: number }
> = {
  idle: { amp: 0.035, gain: 0, speed: 0.35, glow: 0.7, breathe: 0.015, comet: 0 },
  connecting: { amp: 0.03, gain: 0, speed: 0.9, glow: 0.55, breathe: 0.06, comet: 0 },
  listening: { amp: 0.045, gain: 0.12, speed: 0.6, glow: 0.9, breathe: 0, comet: 0 },
  thinking: { amp: 0.07, gain: 0, speed: 2.2, glow: 0.85, breathe: 0, comet: 1 },
  speaking: { amp: 0.055, gain: 0.13, speed: 1.0, glow: 1, breathe: 0, comet: 0 },
};

/** Breaths per second, and the comet's degrees per second (real time, not the mode clock). */
const BREATHS_PER_SEC = 0.7;
const COMET_DEG_PER_SEC = 260;
const COMET_SEGMENTS = 14;
const COMET_SPAN = Math.PI * 0.45;

const POINTS = 72;
const CONTOURS = [0.38, 0.55, 0.72, 0.88];
const MERIDIANS = 6;

/** Closed, softly rippling outline around (c, c). */
function blobPath(c: number, r: number, t: number, amp: number, seed: number): string {
  'worklet';
  let d = '';
  for (let i = 0; i <= POINTS; i += 1) {
    const a = (i / POINTS) * Math.PI * 2;
    const k =
      1 +
      amp *
        (0.55 * Math.sin(3 * a + t * 1.3 + seed) +
          0.3 * Math.sin(5 * a - t * 1.7 + seed * 2.1) +
          0.15 * Math.sin(7 * a + t * 2.3 + seed * 3.7));
    const x = c + r * k * Math.cos(a);
    const y = c + r * k * Math.sin(a);
    d += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)} `;
  }
  return `${d}Z`;
}

function ringPaths(size: number) {
  const c = size / 2;
  // Radial ticks, alternating length, like a dial.
  let ticks = '';
  const n = 96;
  const r0 = size * 0.41;
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * Math.PI * 2;
    const len = i % 2 === 0 ? size * 0.028 : size * 0.016;
    const x1 = c + r0 * Math.cos(a);
    const y1 = c + r0 * Math.sin(a);
    const x2 = c + (r0 + len) * Math.cos(a);
    const y2 = c + (r0 + len) * Math.sin(a);
    ticks += `M${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)} `;
  }
  // Particle dots at slightly jittered radii (deterministic, so no flicker between renders).
  const dots: Array<{ x: number; y: number; r: number; o: number }> = [];
  const m = 64;
  for (let i = 0; i < m; i += 1) {
    const a = (i / m) * Math.PI * 2 + (i % 3) * 0.04;
    const rr = size * (0.455 + ((i * 37) % 11) / 400);
    dots.push({
      x: c + rr * Math.cos(a),
      y: c + rr * Math.sin(a),
      r: i % 4 === 0 ? 1.6 : 1,
      o: 0.35 + ((i * 53) % 7) / 14,
    });
  }
  return { ticks, dots };
}

/** The comet: short arcs along the dial, brightest at the head. */
function cometArcs(size: number) {
  const c = size / 2;
  const r = size * 0.425;
  const arcs: Array<{ d: string; o: number; w: number }> = [];
  const step = COMET_SPAN / COMET_SEGMENTS;
  for (let i = 0; i < COMET_SEGMENTS; i += 1) {
    const a0 = -Math.PI / 2 + i * step;
    const a1 = a0 + step * 1.05;
    const x0 = c + r * Math.cos(a0);
    const y0 = c + r * Math.sin(a0);
    const x1 = c + r * Math.cos(a1);
    const y1 = c + r * Math.sin(a1);
    const f = (i + 1) / COMET_SEGMENTS;
    arcs.push({
      d: `M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`,
      o: f * f,
      w: 1.5 + f * 2.5,
    });
  }
  return arcs;
}

/** Globe meridian: an ellipse whose width follows a slow turn. */
function Meridian({
  index,
  clock,
  c,
  r,
}: {
  index: number;
  clock: SharedValue<number>;
  c: number;
  r: number;
}) {
  const props = useAnimatedProps(() => {
    const turn = clock.value * 0.35 + (index * Math.PI) / MERIDIANS;
    return { rx: Math.abs(Math.cos(turn)) * r * 1.08 };
  });
  return (
    <AnimatedEllipse
      animatedProps={props}
      cx={c}
      cy={c}
      ry={r * 1.08}
      fill="none"
      stroke="#FFFFFF"
      strokeOpacity={0.16}
      strokeWidth={0.8}
    />
  );
}

export function VoiceOrb({
  mode,
  level,
  size = 260,
}: {
  mode: OrbMode;
  /** Live loudness 0..1 of whoever is talking (already smoothed). */
  level: SharedValue<number>;
  size?: number;
}) {
  const c = size / 2;
  const r = size * 0.3;

  // One clock for everything; its speed eases between modes.
  const clock = useSharedValue(0);
  const speed = useSharedValue(MODE[mode].speed);
  const amp = useSharedValue(MODE[mode].amp);
  const gain = useSharedValue(MODE[mode].gain);
  const glow = useSharedValue(MODE[mode].glow);
  const breathe = useSharedValue(MODE[mode].breathe);
  const comet = useSharedValue(MODE[mode].comet);
  /** Real seconds, for the breath and the comet. */
  const t = useSharedValue(0);

  useEffect(() => {
    const m = MODE[mode];
    const cfg = { duration: 600, easing: Easing.inOut(Easing.ease) };
    speed.value = withTiming(m.speed, cfg);
    amp.value = withTiming(m.amp, cfg);
    gain.value = withTiming(m.gain, cfg);
    glow.value = withTiming(m.glow, cfg);
    breathe.value = withTiming(m.breathe, cfg);
    comet.value = withTiming(m.comet, { duration: 350, easing: Easing.out(Easing.ease) });
  }, [mode, speed, amp, gain, glow, breathe, comet]);

  useFrameCallback((frame) => {
    const dt = (frame.timeSincePreviousFrame ?? 16) / 1000;
    clock.value = (clock.value + dt * speed.value) % 1000;
    t.value = (t.value + dt) % 3600;
  });

  const outline = useAnimatedProps(() => ({
    d: blobPath(c, r, clock.value, amp.value + gain.value * level.value, 0),
  }));
  const swirl = useAnimatedProps(() => ({
    d: blobPath(c + r * 0.12, r * 0.62, clock.value * 1.4, 0.16 + level.value * 0.1, 2.4),
  }));
  const swirl2 = useAnimatedProps(() => ({
    d: blobPath(c - r * 0.1, r * 0.48, -clock.value * 1.1, 0.2, 5.1),
  }));
  const contour0 = useAnimatedProps(() => ({
    d: blobPath(c, r * CONTOURS[0]!, clock.value * 0.9, 0.08 + gain.value * level.value, 1.1),
  }));
  const contour1 = useAnimatedProps(() => ({
    d: blobPath(c, r * CONTOURS[1]!, clock.value * 0.8, 0.07 + gain.value * level.value, 1.9),
  }));
  const contour2 = useAnimatedProps(() => ({
    d: blobPath(c, r * CONTOURS[2]!, clock.value * 0.7, 0.06 + gain.value * level.value, 2.7),
  }));
  const contour3 = useAnimatedProps(() => ({
    d: blobPath(c, r * CONTOURS[3]!, clock.value * 0.6, 0.05 + gain.value * level.value, 3.5),
  }));

  // -1..1 breath wave, scaled by how much this mode breathes.
  const breath = (v: number) => {
    'worklet';
    return Math.sin(t.value * Math.PI * 2 * BREATHS_PER_SEC) * v;
  };

  const glowStyle = useAnimatedStyle(() => ({
    opacity: 0.25 + glow.value * 0.35 + level.value * 0.35 + breath(breathe.value) * 2.5,
    transform: [{ scale: 0.92 + level.value * 0.18 + breath(breathe.value) * 1.4 }],
  }));
  const cometStyle = useAnimatedStyle(() => ({
    opacity: comet.value,
    transform: [{ rotate: `${(t.value * COMET_DEG_PER_SEC) % 360}deg` }],
  }));
  const ticksStyle = useAnimatedStyle(() => ({
    opacity: 0.25 + glow.value * 0.3 + level.value * 0.45,
    transform: [{ rotate: `${clock.value * 6}deg` }, { scale: 1 + level.value * 0.06 }],
  }));
  const dotsStyle = useAnimatedStyle(() => ({
    opacity: 0.3 + glow.value * 0.35,
    transform: [{ rotate: `${-clock.value * 9}deg` }, { scale: 1 + level.value * 0.1 }],
  }));
  const coreStyle = useAnimatedStyle(() => ({
    opacity: 0.55 + glow.value * 0.45,
    transform: [{ scale: 1 + level.value * 0.06 + breath(breathe.value) }],
  }));

  const { ticks, dots } = useMemo(() => ringPaths(size), [size]);
  const arcs = useMemo(() => cometArcs(size), [size]);
  const box = { width: size, height: size };

  return (
    <View style={box} pointerEvents="none">
      {/* Soft glow behind everything */}
      <Animated.View style={[StyleSheet.absoluteFill, glowStyle]}>
        <Svg width={size} height={size}>
          <Defs>
            <RadialGradient id="orbGlow" cx="50%" cy="50%" r="50%">
              <Stop offset="0.35" stopColor="#5B5CFF" stopOpacity="0.55" />
              <Stop offset="0.7" stopColor="#8A3DFF" stopOpacity="0.18" />
              <Stop offset="1" stopColor="#8A3DFF" stopOpacity="0" />
            </RadialGradient>
          </Defs>
          <Circle cx={c} cy={c} r={c} fill="url(#orbGlow)" />
        </Svg>
      </Animated.View>

      {/* Particle ring */}
      <Animated.View style={[StyleSheet.absoluteFill, dotsStyle]}>
        <Svg width={size} height={size}>
          {dots.map((p, i) => (
            <Circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={p.r}
              fill={i % 3 === 0 ? '#E07BFF' : '#8FB4FF'}
              opacity={p.o}
            />
          ))}
        </Svg>
      </Animated.View>

      {/* Dial ticks */}
      <Animated.View style={[StyleSheet.absoluteFill, ticksStyle]}>
        <Svg width={size} height={size}>
          <Defs>
            <LinearGradient id="tickGrad" x1="0" y1="0" x2="1" y2="1">
              <Stop offset="0" stopColor="#7FA8FF" />
              <Stop offset="1" stopColor="#C77DFF" />
            </LinearGradient>
          </Defs>
          <Path d={ticks} stroke="url(#tickGrad)" strokeWidth={1.4} strokeLinecap="round" />
        </Svg>
      </Animated.View>

      {/* Comet: only while thinking */}
      <Animated.View style={[StyleSheet.absoluteFill, cometStyle]}>
        <Svg width={size} height={size}>
          {arcs.map((a, i) => (
            <Path
              key={i}
              d={a.d}
              stroke={i > COMET_SEGMENTS * 0.6 ? '#F2E9FF' : '#B98CFF'}
              strokeOpacity={a.o}
              strokeWidth={a.w}
              strokeLinecap="round"
              fill="none"
            />
          ))}
        </Svg>
      </Animated.View>

      {/* Core */}
      <Animated.View style={[StyleSheet.absoluteFill, coreStyle]}>
        <Svg width={size} height={size}>
          <Defs>
            <RadialGradient id="coreFill" cx="38%" cy="32%" r="75%">
              <Stop offset="0" stopColor="#6FE3FF" />
              <Stop offset="0.35" stopColor="#3F6BFF" />
              <Stop offset="0.75" stopColor="#6A35F0" />
              <Stop offset="1" stopColor="#C23CE8" />
            </RadialGradient>
            <LinearGradient id="rimGrad" x1="0" y1="0" x2="1" y2="1">
              <Stop offset="0" stopColor="#8FD8FF" />
              <Stop offset="0.5" stopColor="#8C7BFF" />
              <Stop offset="1" stopColor="#F07BFF" />
            </LinearGradient>
            <RadialGradient id="gloss" cx="50%" cy="50%" r="50%">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity="0.55" />
              <Stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
            </RadialGradient>
            <ClipPath id="orbClip">
              <AnimatedPath animatedProps={outline} />
            </ClipPath>
          </Defs>

          <AnimatedPath animatedProps={outline} fill="url(#coreFill)" />

          <G clipPath="url(#orbClip)">
            {/* Liquid swirl inside */}
            <AnimatedPath animatedProps={swirl} fill="#E05CFF" opacity={0.32} />
            <AnimatedPath animatedProps={swirl2} fill="#5FE0FF" opacity={0.28} />
            {/* Wireframe mesh */}
            {[contour0, contour1, contour2, contour3].map((p, i) => (
              <AnimatedPath
                key={`c${i}`}
                animatedProps={p}
                fill="none"
                stroke="#FFFFFF"
                strokeOpacity={0.22}
                strokeWidth={0.9}
              />
            ))}
            {Array.from({ length: MERIDIANS }, (_, i) => (
              <Meridian key={`m${i}`} index={i} clock={clock} c={c} r={r} />
            ))}
            {/* Glass highlight */}
            <Ellipse cx={c - r * 0.32} cy={c - r * 0.42} rx={r * 0.42} ry={r * 0.24} fill="url(#gloss)" />
          </G>

          <AnimatedPath
            animatedProps={outline}
            fill="none"
            stroke="url(#rimGrad)"
            strokeWidth={1.6}
            strokeOpacity={0.9}
          />
        </Svg>
      </Animated.View>
    </View>
  );
}
