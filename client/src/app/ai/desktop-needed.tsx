import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Palette, usePalette } from '@/constants/theme';

/** 「デスクトップ版で追加」 from anywhere but the desktop app: the AI runs on a computer, so the desktop app is needed first. */
export default function DesktopNeeded() {
  const c = usePalette();
  const s = styles(c);
  return (
    <ScrollView style={s.fill} contentContainerStyle={s.body}>
      <Text style={s.text}>Windows か Mac に Tegami のデスクトップ版を入れると、そのパソコンで動く AI を友だちAIとして追加できます。</Text>
      <View style={s.row}>
        <Pressable role="button" aria-label="デスクトップ版を入れる" testID="get-desktop" style={s.button} onPress={() => void Linking.openURL('https://tegami.chat')}>
          <Text style={s.buttonText}>デスクトップ版を入れる</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: c.background },
    body: { padding: 16, gap: 16, maxWidth: 560, width: '100%', alignSelf: 'center' },
    text: { fontSize: 16, lineHeight: 24, color: c.text },
    row: { flexDirection: 'row' },
    button: { minHeight: 44, paddingHorizontal: 20, borderRadius: 22, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    buttonText: { fontSize: 16, fontWeight: '600', color: c.onAccent },
  });
