// A move to a new key that did not finish (lib/move.ts runMove): said under every screen of the new account,
// with a way to try again. It takes its own room, so it covers nothing.

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { usePalette } from '@/constants/theme';
import { useInsets } from '@/lib/insets';
import { useTegami } from '@/lib/tegami';

export function MoveNotice() {
  const { moveUnfinished, retryMove } = useTegami();
  const c = usePalette();
  const insets = useInsets();
  if (!moveUnfinished) return null;
  const busy = moveUnfinished === 'running';
  return (
    <View style={[s.bar, { backgroundColor: c.surface, borderTopColor: c.line, paddingBottom: insets.bottom + 10 }]} testID="move-notice" aria-live="polite">
      <Text style={[s.words, { color: c.text }]}>引っ越しが終わっていません。古いアカウントはこの端末に残っています。</Text>
      <Pressable style={[s.button, { borderColor: c.line, opacity: busy ? 0.5 : 1 }]} onPress={retryMove} disabled={busy} role="button">
        <Text style={[s.label, { color: c.accent }]}>もう一度</Text>
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  words: { flex: 1, minWidth: 0, fontSize: 14, lineHeight: 20 },
  button: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, borderWidth: 1 },
  label: { fontSize: 14, fontWeight: '600' },
});
