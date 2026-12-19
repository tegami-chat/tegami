// A small dot and 「動いている」/「止まっている」 next to my own AI friend's name (lib/ai-alive.ts).
// Shows nothing for people, for other people's AIs, or until the AI has been heard from.

import { useEffect } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';

import { usePalette } from '@/constants/theme';
import { ALIVE_ASK_EVERY, useAiAlive } from '@/lib/ai-alive';
import { aiFeaturesShown } from '@/lib/features';
import { PHONE_AI_TAG } from '@/lib/phone-ai/ask';
import { isMyAi, useTegami } from '@/lib/tegami';

/** The tag on the talk list row of an AI I run in the desktop app (the phone's AI has its own, below). */
export const DESKTOP_AI_TAG = 'デスクトップ版';

export function AiOnline({ pubkey, testID = 'ai-online' }: { pubkey: string; testID?: string }) {
  const c = usePalette();
  const state = useAiAlive(pubkey);
  if (!aiFeaturesShown || !state) return null;
  const word = state === 'online' ? '動いている' : '止まっている';
  const color = state === 'online' ? c.accent : c.muted;
  return (
    <View style={s.row} accessibilityLabel={word} aria-label={word} role="img" testID={testID}>
      <View style={[s.dot, { backgroundColor: color }]} />
      <Text style={[s.text, { color }]}>{word}</Text>
    </View>
  );
}

/** The same small line for my own AI friend that runs in the desktop app. Shows nothing for anyone else. */
export function DesktopAiTag({ pubkey, testID = 'desktop-ai-tag' }: { pubkey: string; testID?: string }) {
  const c = usePalette();
  const { contacts } = useTegami();
  if (!aiFeaturesShown || !contacts.some((x) => x.pubkey === pubkey && isMyAi(x))) return null;
  return (
    <Text style={[s.text, { color: c.muted }]} testID={testID}>
      {DESKTOP_AI_TAG}
    </Text>
  );
}

/** The small 「AI」 tag next to the name of a friend AI in the desktop layout (the same frame as the 「AI」 mark on a message). */
export function AiTag({ testID = 'ai-tag' }: { testID?: string }) {
  const c = usePalette();
  if (!aiFeaturesShown) return null;
  return (
    <View style={{ borderWidth: 1, borderColor: c.line, borderRadius: 6, paddingHorizontal: 4 }} aria-label="AI" testID={testID}>
      <Text style={[s.text, { color: c.muted, fontSize: 11 }]}>AI</Text>
    </View>
  );
}

/** The same small line for the phone's AI: it has no connection to be online or offline, so it says what it runs on. */
export function PhoneAiTag({ testID = 'phone-ai-tag' }: { testID?: string }) {
  const c = usePalette();
  return (
    <Text style={[s.text, { color: c.muted }]} testID={testID}>
      {PHONE_AI_TAG}
    </Text>
  );
}

/**
 * While the app is in front and a screen with my AIs is shown: ask my AIs when it opens or comes
 * back to the front (an AI asked within a minute is left alone), then every 10 minutes.
 */
export function useAiAliveWatch(enabled = true) {
  const { contacts, askAlive } = useTegami();
  const mine = enabled && aiFeaturesShown ? contacts.filter(isMyAi).length : 0;
  useEffect(() => {
    if (!mine) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // The connection may not be up yet when a screen opens: try again every second for a while.
    const ask = (left = 15) => {
      clearTimeout(retry);
      if (!askAlive() && left > 0) retry = setTimeout(() => ask(left - 1), 1000);
    };
    const start = () => {
      ask();
      clearInterval(timer);
      timer = setInterval(() => ask(), ALIVE_ASK_EVERY);
    };
    const stop = () => {
      clearInterval(timer);
      clearTimeout(retry);
      timer = undefined;
    };
    if (AppState.currentState === 'active') start();
    const sub = AppState.addEventListener('change', (st) => (st === 'active' ? start() : stop()));
    return () => {
      stop();
      sub.remove();
    };
  }, [mine, askAlive]);
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
  // The ink of 「動いている」 sits a little low in its line box, so the dot goes 1px down to look level.
  dot: { width: 8, height: 8, borderRadius: 4, transform: [{ translateY: 1 }] },
  text: { fontSize: 12, fontWeight: '500', flexShrink: 0 },
});
