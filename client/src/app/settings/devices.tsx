import makeQr from 'qrcode-generator';
import { useEffect, useState } from 'react';
import { Image, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { Platform } from 'react-native';

import { ActionRow, CustomRow, SettingsPage, SettingsSection, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { useTegami } from '@/lib/tegami';

/** Using this account on another device: a link and a QR code that stop working after 10 minutes. */
export default function DevicesSettings() {
  const c = usePalette();
  const s = { ...settingsStyles(c), ...styles(c) };
  const { makeTransferLink } = useTegami();
  // The iPhone's list draws the card itself: our own cards inside it have no border of their own.
  const flat = Platform.OS === 'ios' ? s.flat : undefined;

  const [transfer, setTransfer] = useState<{ link: string; expiresAt: number; qr: string } | null>(null);
  const [transferFailed, setTransferFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  // The link stops working after 10 minutes; take it off the screen then.
  useEffect(() => {
    if (!transfer) return;
    const t = setTimeout(() => setTransfer(null), Math.max(0, transfer.expiresAt * 1000 - Date.now()));
    return () => clearTimeout(t);
  }, [transfer]);

  async function makeLink() {
    setTransferFailed(false);
    setCopied(false);
    try {
      const t = await makeTransferLink();
      const qr = makeQr(0, 'M');
      qr.addData(t.link);
      qr.make();
      setTransfer({ ...t, qr: qr.createDataURL(6, 2) });
    } catch {
      setTransferFailed(true);
    }
  }

  async function shareLink() {
    if (!transfer) return;
    try {
      await navigator.clipboard.writeText(transfer.link);
      setCopied(true);
    } catch {
      await Share.share({ message: transfer.link });
    }
  }

  const until = transfer ? new Date(transfer.expiresAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <SettingsPage>
      <SettingsSection first footer={transferFailed && 'リンクを作れませんでした。通信を確認して、もう一度試してください。'}>
        {transfer ? (
          <CustomRow>
            <View style={[s.card, s.transfer, flat]}>
              <Image source={{ uri: transfer.qr }} style={s.qr} accessibilityLabel="ほかの端末で読み取るQRコード" />
              <Text style={s.linkText} selectable>
                {transfer.link}
              </Text>
              <Pressable style={s.inlineBtn} onPress={shareLink} role="button">
                <Text style={s.action}>{copied ? 'コピーしました' : 'リンクをコピー'}</Text>
              </Pressable>
              <Text style={s.warn}>{until}まで有効です。このリンクを開いた人は、あなたのアカウントを使えます。自分の端末だけで開いてください。</Text>
            </View>
          </CustomRow>
        ) : (
          <ActionRow label="ほかの端末でも使う" onPress={makeLink} />
        )}
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    transfer: { alignItems: 'center', gap: 12 },
    flat: { backgroundColor: 'transparent', borderWidth: 0, paddingHorizontal: 0 },
    qr: { width: 220, height: 220, borderRadius: 8, backgroundColor: '#fff' },
    linkText: { fontSize: 12, color: c.muted, textAlign: 'center' },
    warn: { fontSize: 13, color: c.text, lineHeight: 20, textAlign: 'center' },
  });
