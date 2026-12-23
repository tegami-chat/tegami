// A short choice (2 to 4 options): the pills of the browser and Android. The iPhone version is
// choice-segments.ios.tsx (the system's segmented control).
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Palette, usePalette } from '@/constants/theme';

export type Segment<T extends string> = { value: T; label: string; ariaLabel: string };
export type ChoiceSegmentsProps<T extends string> = { options: Segment<T>[]; value: T; onChange: (value: T) => void; ariaLabel: string };

export function ChoiceSegments<T extends string>({ options, value, onChange, ariaLabel }: ChoiceSegmentsProps<T>) {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.terms} role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => {
        const picked = o.value === value;
        return (
          <Pressable key={o.value} role="radio" aria-checked={picked} aria-label={o.ariaLabel} onPress={() => onChange(o.value)} style={[s.term, picked && s.termPicked]}>
            <Text style={[s.termText, picked && s.termTextPicked]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    terms: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingVertical: 12 },
    term: { minHeight: 40, paddingHorizontal: 12, borderRadius: 20, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center' },
    termPicked: { backgroundColor: c.accent, borderColor: c.accent },
    termText: { fontSize: 13, color: c.text },
    termTextPicked: { color: c.onAccent, fontWeight: '600' },
  });
