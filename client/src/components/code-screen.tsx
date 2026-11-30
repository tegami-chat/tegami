import { useState } from 'react';
import { Pressable, ScrollView, Share, StyleSheet, Text, View } from 'react-native';

import { Palette, usePalette } from '@/constants/theme';
import { useInsets } from '@/lib/insets';

/**
 * A recovery code, full screen, until the person says they kept it. The account's first code (right after
 * 「アカウントを作成」) and the code shown before a logout that cannot log back in with a passkey.
 * `inSheet`: it sits in an iPhone page sheet, which has no status bar above it.
 */
export function CodeScreen({ code, onKept, inSheet = false }: { code: string; onKept: () => void; inSheet?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  const insets = useInsets();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      await Share.share({ message: code });
    }
  }

  return (
    <View style={[s.page, { paddingTop: inSheet ? 0 : insets.top, paddingBottom: insets.bottom }]}>
      <ScrollView contentContainerStyle={s.body}>
        <Text style={s.code} selectable testID="recovery-code">
          {code}
        </Text>
        <Text style={s.warn}>パスワード管理アプリか紙に保管してください。</Text>
        <Pressable style={({ pressed }) => [s.outlined, pressed && s.pressed]} onPress={copy} role="button">
          <Text style={s.outlinedText}>{copied ? 'コピーしました' : 'コードをコピー'}</Text>
        </Pressable>
        <Pressable style={({ pressed }) => [s.primary, pressed && s.pressed]} onPress={onKept} role="button">
          <Text style={s.primaryText}>保管しました</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: c.background },
    body: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 16, paddingVertical: 32 },
    code: { fontSize: 20, color: c.text, fontWeight: '600', letterSpacing: 1, textAlign: 'center', fontFamily: 'monospace' },
    warn: { fontSize: 13, color: c.text, lineHeight: 20, textAlign: 'center', maxWidth: 320 },
    primary: { backgroundColor: c.accent, borderRadius: 999, height: 52, width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center' },
    primaryText: { color: c.onAccent, fontSize: 17, fontWeight: '600' },
    outlined: { borderWidth: 1.5, borderColor: c.accent, borderRadius: 999, height: 52, width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center' },
    outlinedText: { color: c.accent, fontSize: 17, fontWeight: '600' },
    pressed: { opacity: 0.6 },
  });
