// The switch at the top left of the トーク tab on Android (the iPhone has the system's own in
// list-switch.ios.tsx): two choices in one round frame, the chosen one filled.
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Palette, usePalette } from '@/constants/theme';


const CHOICES: ['chats' | 'friends' | 'ai', string][] = [
  ['chats', 'トーク'],
  ['friends', '友だち'],
  ['ai', '友だちAI'],
];

/** `ai` adds the third choice 友だちAI (the desktop layout's list column, when the AI screens are shown). */
export function ListSwitch<T extends 'chats' | 'friends' | 'ai'>({ value, onChange, ai = false }: { value: T; onChange: (v: T) => void; ai?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.frame} role="tablist" testID="list-switch">
      {CHOICES.filter(([v]) => ai || v !== 'ai').map(([v, label]) => (
        <Pressable key={v} role="tab" aria-selected={value === v} style={[s.choice, value === v && s.on]} onPress={() => onChange(v as T)}>
          <Text style={[s.text, value === v && s.onText]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    frame: { flexDirection: 'row', borderRadius: 18, borderWidth: 1, borderColor: c.line, padding: 2 },
    choice: { minHeight: 32, paddingHorizontal: 12, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
    on: { backgroundColor: c.text },
    text: { fontSize: 14, color: c.text },
    onText: { color: c.background, fontWeight: '600' },
  });
