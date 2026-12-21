import { router } from 'expo-router';
import { useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { Badge } from '@/components/chat-row';
import { CodeScreen } from '@/components/code-screen';
import { Dialog, DialogLayer } from '@/components/dialog';
import { Palette, usePalette } from '@/constants/theme';
import { accounts, addAccount, readyAccounts, switchAccount, useAccounts, useNewMarks, type AccountEntry } from '@/lib/accounts';
import { closeSettingsWindow } from '@/lib/settings-window';
import { shortId, useTegami } from '@/lib/tegami';

export function accountName(a: AccountEntry) {
  return a.name || (a.pubkey ? shortId(a.pubkey) : '名前なし');
}

/** Leaves the screen the person is on before the app remounts on another account. */
export function toChats() {
  try {
    if (router.canDismiss()) router.dismissAll();
    router.replace('/');
  } catch {
    // No screens yet (the first screen or the lock screen): nothing to leave.
  }
}

export function goToAccount(id: string) {
  closeSettingsWindow();
  toChats();
  switchAccount(id);
}

export function startAddingAccount() {
  closeSettingsWindow();
  toChats();
  addAccount();
}

/**
 * The one logout window: this device forgets the account (it stays on other devices, on the relay and in a recovery
 * backup). `withCode`: the account is open, so 「復旧コードを表示」 can make its recovery code first. `id`: another
 * account of this device (the open one when left out).
 */
export function LogoutFlow({ id, withCode, onClose }: { id?: string; withCode: boolean; onClose: () => void }) {
  const { removeFromDevice, prepareLogout, codeForLogout } = useTegami();
  const [step, setStep] = useState<'ask' | 'pending' | 'failed'>('ask');
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function finish() {
    onClose();
    if (!id || id === accounts().current) toChats();
    await removeFromDevice(id);
  }

  async function logout() {
    if (busy) return;
    if (!withCode) return void finish();
    setBusy(true);
    try {
      if ((await prepareLogout()) === 'pending') setStep('pending');
      else await finish();
    } catch {
      setStep('failed');
    } finally {
      setBusy(false);
    }
  }

  async function showCode() {
    if (busy) return;
    setBusy(true);
    try {
      setCode(await codeForLogout());
    } catch {
      setStep('failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Modal visible={!!code} animationType="slide" presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'} onRequestClose={() => {}}>
        {code && (
          <CodeScreen
            inSheet={Platform.OS === 'ios'}
            code={code}
            onKept={() => {
              setCode(null);
              void finish();
            }}
          />
        )}
      </Modal>
      <DialogLayer visible={!code} onRequestClose={onClose}>
        {!code && step === 'ask' && (
          <Dialog
            title="ログアウトしますか？"
            text="この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。"
            stacked={withCode}
            onClose={onClose}
            buttons={[
              { label: 'キャンセル', variant: 'outlined', onPress: onClose },
              ...(withCode ? [{ label: '復旧コードを表示', variant: 'outlined' as const, onPress: () => void showCode() }] : []),
              { label: 'ログアウト', variant: 'danger', onPress: () => void logout() },
            ]}
          />
        )}
        {!code && step === 'pending' && (
          <Dialog
            title="いまはログアウトできません"
            text="復旧コードを預けられませんでした。時間をおいてやり直してください。"
            onClose={onClose}
            buttons={[{ label: '閉じる', variant: 'outlined', onPress: onClose }]}
          />
        )}
        {!code && step === 'failed' && (
          <Dialog
            title="ログアウトできませんでした"
            text="通信を確認して、もう一度試してください。"
            onClose={onClose}
            buttons={[{ label: '閉じる', variant: 'outlined', onPress: onClose }]}
          />
        )}
      </DialogLayer>
    </>
  );
}

/**
 * The accounts on this device: tap one to switch to it, or add one. With more than one, each
 * can be removed from this device (it stays on the others and on the relay).
 */
export function AccountList({ add = true, flat = false }: { add?: boolean; flat?: boolean }) {
  const c = usePalette();
  const s = styles(c);
  const index = useAccounts();
  const list = readyAccounts(index);
  const marks = useNewMarks();
  const [removing, setRemoving] = useState<AccountEntry | null>(null);
  // Not on the lock screen (add is false there): removing is for an open app.
  const canRemove = add && list.length > 1;
  return (
    <View style={[s.card, flat && s.flat]}>
      {list.map((a, i) => {
        const current = a.id === index.current;
        // Known only through notifications: an account without them never shows it.
        const fresh = !current && a.pubkey ? (marks[a.pubkey] ?? 0) : 0;
        return (
          <View key={a.id} style={[s.rowWrap, i > 0 && s.line]}>
            <Pressable
              style={[s.row, flat && s.flatRow]}
              onPress={() => goToAccount(a.id)}
              disabled={current}
              role="button"
              aria-label={current ? `${accountName(a)}（使用中）` : fresh ? `${accountName(a)}（未読 ${fresh}件）` : accountName(a)}>
              <Text style={s.name} numberOfLines={1}>
                {accountName(a)}
              </Text>
              {current && <Text style={s.current}>使用中</Text>}
              {fresh > 0 && <Badge count={fresh} />}
            </Pressable>
            {canRemove && (
              <Pressable style={[s.remove, flat && s.flatRemove]} onPress={() => setRemoving(a)} role="button" aria-label={`ログアウト（${accountName(a)}）`}>
                <Text style={s.removeText}>ログアウト</Text>
              </Pressable>
            )}
          </View>
        );
      })}
      {removing && (
        <LogoutFlow id={removing.id} withCode={removing.id === index.current} onClose={() => setRemoving(null)} />
      )}
      {add && (
        <Pressable style={[s.addRow, flat && s.flatRow, list.length > 0 && s.line]} onPress={startAddingAccount} role="button">
          <Text style={s.add}>アカウントを追加</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    card: { backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.line, width: '100%' },
    row: { flexGrow: 1, flexShrink: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
    addRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
    rowWrap: { flexDirection: 'row', alignItems: 'center' },
    remove: { minWidth: 44, minHeight: 44, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
    removeText: { fontSize: 15, color: c.danger, fontWeight: '600' },
    // Inside the iPhone's settings list, which draws the card itself.
    flat: { backgroundColor: 'transparent', borderWidth: 0 },
    // The list already insets its rows: the text starts where the other rows' text does.
    flatRow: { paddingHorizontal: 0 },
    flatRemove: { paddingRight: 0 },
    line: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    name: { flex: 1, fontSize: 16, color: c.text },
    current: { fontSize: 13, color: c.muted },
    add: { fontSize: 16, color: c.accent, fontWeight: '600' },
  });
