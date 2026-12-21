// The parts of a chat as LINE draws them, shared by the chat screen and the phone AI chat: the
// bubble with its small tail, the time beside it, the round date label, the date that floats
// while the list scrolls, and the button back to the newest message.

import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Animated, AppState, Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { Avatar } from '@/components/avatar';
import { Palette, usePalette } from '@/constants/theme';
import type { createScrollBus } from '@/lib/chat-scroll';
import { dayKey, dayLabel, msToMidnight } from '@/lib/chat-time';
import type { FileRef } from '@/lib/files';

export const AVATAR_SIZE = 30;
const AVATAR_GAP = 6;

/** How wide a bubble may be: about 70% of the chat, and never more than 520. */
export function bubbleMax(areaWidth: number): number {
  return Math.min(520, Math.round(areaWidth * 0.7));
}

/** The day's number, new each local midnight, so the labels 今日 and 昨日 never stay behind. */
export function useToday(): number {
  const [day, setDay] = useState(() => dayKey(Date.now() / 1000));
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const check = () => setDay(dayKey(Date.now() / 1000));
    const arm = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        check();
        arm();
      }, msToMidnight() + 1000);
    };
    arm();
    // A phone asleep past midnight wakes with the old day.
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        check();
        arm();
      }
    });
    return () => {
      clearTimeout(t);
      sub.remove();
    };
  }, []);
  return day;
}

/**
 * The short tail at a bubble's top corner: it comes out of the rounded corner (radius 18, kept) a little
 * way down, in the bubble's own colour. Points are in pt from the bubble's top left corner; mine is mirrored.
 */
function Tail({ mine, color }: { mine: boolean; color: string }) {
  return (
    <View
      pointerEvents="none"
      testID="tail"
      style={[
        { position: 'absolute', top: 0, width: 11, height: 10 },
        mine ? { right: -3, transform: [{ scaleX: -1 }] } : { left: -3 },
      ]}>
      <Svg width={11} height={10} viewBox="-3 0 11 10">
        <Path d="M-2.7 1.3 C-0.5 3 2.5 4.2 6 3.8 L8 9 L1.8 9.7 C-0.5 7.5 -2.2 4.5 -2.7 1.3 Z" fill={color} />
      </Svg>
    </View>
  );
}

/** The column left of someone else's messages: the avatar at a run's first message, empty after it. */
export function AvatarSlot({ show, name, file }: { show: boolean; name: string; file?: FileRef | null }) {
  return (
    <View style={{ width: AVATAR_SIZE, marginRight: AVATAR_GAP, alignSelf: 'flex-start' }}>
      {show ? <Avatar name={name} file={file} size={AVATAR_SIZE} /> : null}
    </View>
  );
}

/**
 * A bubble: no outline, corners 18, a tail on a run's first one. The name (a group, someone else)
 * sits above it. Without a frame (a photo, a sticker) nothing is drawn around the content.
 */
export function BubbleBox({
  mine,
  tail,
  frameless,
  max,
  name,
  style,
  children,
}: {
  mine: boolean;
  tail: boolean;
  frameless?: boolean;
  max: number;
  name?: string | null;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const c = usePalette();
  const s = styles(c);
  const color = mine ? c.mine : c.theirs;
  return (
    <View style={[s.column, { maxWidth: max }]}>
      {name ? (
        <Text style={s.name} numberOfLines={1}>
          {name}
        </Text>
      ) : null}
      {frameless ? (
        <View style={[s.frameless, style]}>{children}</View>
      ) : (
        <View testID="bubble" style={[s.bubble, { backgroundColor: color }, style]}>
          {children}
          {tail ? <Tail mine={mine} color={color} /> : null}
        </View>
      )}
    </View>
  );
}

/** The time beside a bubble, at its bottom: right of someone else's, left of mine. A mark goes above it. */
export function TimeSlot({ mine, text, above }: { mine: boolean; text: string; above?: ReactNode }) {
  const s = styles(usePalette());
  return (
    <View testID="time" style={[s.timeSlot, mine ? s.timeMine : s.timeTheirs]}>
      {above}
      <Text style={s.time} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

/** The small round label: a date, or a call or a notice. */
export function Chip({ text, missed, testID }: { text: string; missed?: boolean; testID?: string }) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.chip} testID={testID}>
      <Text style={[s.chipText, missed && { color: c.accent }]}>{text}</Text>
    </View>
  );
}

/** The row above the first message of a day. */
export function DayChip({ at }: { at: number }) {
  return <Chip text={dayLabel(at)} testID="day-chip" />;
}

type Bus = ReturnType<typeof createScrollBus>;

/**
 * The date of the message at the top of the list, floating over it while the list moves and
 * fading away a moment after it stops. It never takes a tap. When that day's own label is already
 * in full view at the top, it stays away (two labels for one day).
 */
export function FloatingDate({ bus, at, ownLabelAtTop }: { bus: Bus; at: (index: number) => number | undefined; ownLabelAtTop: (index: number) => boolean }) {
  const c = usePalette();
  const s = styles(c);
  const st = useSyncExternalStore(bus.subscribe, bus.get, bus.get);
  const [opacity] = useState(() => new Animated.Value(0));
  const time = st.top >= 0 ? at(st.top) : undefined;
  const label = time !== undefined ? dayLabel(time) : '';
  // The last label stays while the date fades out.
  const [seen, setSeen] = useState('');
  if (label && label !== seen) setSeen(label);
  const show = st.moving && time !== undefined && !(st.topFull && ownLabelAtTop(st.top));
  useEffect(() => {
    Animated.timing(opacity, { toValue: show ? 1 : 0, duration: show ? 120 : 200, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [show, opacity]);
  return (
    <Animated.View style={[s.floating, { opacity }]} pointerEvents="none" testID="floating-date" aria-hidden={!show}>
      <View style={s.chip}>
        <Text style={s.chipText}>{label || seen}</Text>
      </View>
    </Animated.View>
  );
}

/** The button back to the newest message, bottom right, only when the list is far from it. */
export function ToBottom({ bus, onPress }: { bus: Bus; onPress: () => void }) {
  const c = usePalette();
  const s = styles(c);
  const away = useSyncExternalStore(bus.subscribe, () => bus.get().away, () => false);
  if (!away) return null;
  return (
    <Pressable role="button" aria-label="最新のメッセージへ" testID="to-bottom" style={s.toBottom} hitSlop={4} onPress={onPress}>
      <MaterialIcons name="arrow-downward" size={22} color={c.text} />
    </Pressable>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    column: { flexShrink: 1 },
    bubble: { borderRadius: 18, paddingHorizontal: 14, paddingVertical: 7, userSelect: 'none' },
    frameless: { flexShrink: 1 },
    name: { fontSize: 11, fontWeight: '700', color: c.muted, marginBottom: 3, marginLeft: 2, maxWidth: '100%' },
    timeSlot: { flexShrink: 0, justifyContent: 'flex-end', gap: 2, marginBottom: 1 },
    timeTheirs: { marginLeft: 6, alignItems: 'flex-start' },
    timeMine: { marginRight: 6, alignItems: 'flex-end' },
    time: { fontSize: 11, color: c.muted },
    chip: { alignSelf: 'center', backgroundColor: c.pill, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 },
    chipText: { fontSize: 12, lineHeight: 16, color: c.text },
    floating: { position: 'absolute', top: 8, left: 0, right: 0, alignItems: 'center', zIndex: 30, pointerEvents: 'none' },
    toBottom: {
      position: 'absolute',
      right: 12,
      bottom: 12,
      width: 36,
      height: 36,
      borderRadius: 8,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.line,
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 30,
      boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
    },
  });
