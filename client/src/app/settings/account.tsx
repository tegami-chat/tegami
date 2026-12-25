import { useState } from 'react';
import { Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';

import { AccountList, LogoutFlow } from '@/components/account-list';
import { Dialog, DialogLayer } from '@/components/dialog';
import { ActionRow, CustomRow, LinkRow, PersonRow, SettingsPage, SettingsSection, TextRow, ValueRow, settingsStyles } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { DEVICE_SHOW_SECONDS, thisDevice } from '@/lib/devices';
import { useGo, useInPageStack } from '@/lib/page-nav';
import { UnsentError } from '@/lib/move';
import { shortId, useTegami } from '@/lib/tegami';

/** The account: which ones are on this device, how the key is kept, another device, recovery, deleting. */
export default function AccountSettings() {
  const c = usePalette();
  const s = { ...settingsStyles(c), ...styles(c) };
  const go = useGo();
  // In the desktop layout's settings the accounts of this device, and logging out of them, are the app's settings; here is what belongs to this account.
  const inStack = useInPageStack();
  const {
    myName,
    protectedByPasskey,
    passkeyStore,
    recoveryOn,
    makeRecoveryCode,
    turnOffRecovery,
    recoveryBehind,
    me,
    deleteAccount,
    devices,
    thisDeviceId,
    deviceLogoutAsked,
    askDeviceLogout,
    startMove,
  } = useTegami();
  const accountLabel = myName || (me ? shortId(me) : '');
  const [confirm, setConfirm] = useState<null | 'everywhere' | 'move'>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  // The device whose logout the person is being asked to confirm.
  const [logoutOf, setLogoutOf] = useState<{ id: string; n: string } | null>(null);
  const [askFailed, setAskFailed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [moving, setMoving] = useState(false);
  const [moveFailed, setMoveFailed] = useState<false | 'unsent' | 'failed'>(false);

  async function moveAway() {
    setConfirm(null);
    setMoving(true);
    setMoveFailed(false);
    try {
      await startMove();
    } catch (e) {
      setMoveFailed(e instanceof UnsentError ? 'unsent' : 'failed');
      setMoving(false);
    }
  }

  async function askLogout() {
    const target = logoutOf;
    setLogoutOf(null);
    if (!target) return;
    setAskFailed(false);
    try {
      await askDeviceLogout(target.id);
    } catch {
      setAskFailed(true);
    }
  }

  // This device is always in the list, even before its first record has gone out.
  const nowSec = Math.floor(Date.now() / 1000);
  const mine = thisDevice();
  const rows = [
    ...(devices.some((d) => d.id === thisDeviceId) ? [] : [{ id: thisDeviceId, n: mine.n, t: mine.t, at: nowSec }]),
    ...devices,
  ]
    .filter((d) => nowSec - d.at < DEVICE_SHOW_SECONDS)
    .sort((a, b) => b.at - a.at);
  const usedAt = (at: number) => `最後に使った日時：${new Date(at * 1000).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;

  async function deleteEverywhere() {
    setConfirm(null);
    setDeleting(true);
    setDeleteFailed(false);
    try {
      await deleteAccount();
    } catch {
      setDeleteFailed(true);
      setDeleting(false);
    }
  }

  // The recovery code is shown once, right after it is made, and never kept on screen after.
  const [newCode, setNewCode] = useState<string | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState<null | 'make' | 'off'>(null);

  async function makeCode() {
    setRecoveryBusy(true);
    setRecoveryFailed(null);
    setCodeCopied(false);
    try {
      setNewCode(await makeRecoveryCode());
    } catch {
      setRecoveryFailed('make');
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function stopRecovery() {
    setRecoveryBusy(true);
    setRecoveryFailed(null);
    try {
      await turnOffRecovery();
      setNewCode(null);
    } catch {
      setRecoveryFailed('off');
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function copyCode() {
    if (!newCode) return;
    try {
      await navigator.clipboard.writeText(newCode);
      setCodeCopied(true);
    } catch {
      await Share.share({ message: newCode });
    }
  }

  const dialogs = (
    <>
    {loggingOut && <LogoutFlow withCode onClose={() => setLoggingOut(false)} />}
    <DialogLayer visible={!!confirm || !!logoutOf} onRequestClose={() => { setConfirm(null); setLogoutOf(null); }}>
      {logoutOf && (
        <Dialog
          title={`${logoutOf.n}からログアウトしますか？`}
          text={`${logoutOf.n}は、次にTegamiを開いた時にログアウトします。`}
          onClose={() => setLogoutOf(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setLogoutOf(null) },
            { label: 'ログアウト', variant: 'danger', onPress: () => void askLogout() },
          ]}
        />
      )}
      {confirm === 'move' && (
        <Dialog
          title="新しいアカウントに引っ越しますか？"
          text="新しい鍵のアカウントを作り、友だち、グループ、設定、この端末のトークを写します。そのあと友だち一人ずつに引っ越しを知らせ、今の鍵をTegamiのサーバーで止めます。今のアカウントは元に戻せません。友だちは、本人に確かめて「切り替える」を押すまで、今までの鍵のままです。復旧コードは引き継がれないので、引っ越しの後に作り直してください。"
          onClose={() => setConfirm(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setConfirm(null) },
            { label: '引っ越す', variant: 'danger', onPress: () => void moveAway() },
          ]}
        />
      )}
      {confirm === 'everywhere' && (
        <Dialog
          title={`${accountLabel}のアカウントを削除しますか？`}
          text="トーク履歴、友だち、スタンプ、復旧コードがすべて消え、元に戻せません。ほかの端末でも、このアカウントは使えなくなります。"
          onClose={() => setConfirm(null)}
          buttons={[
            { label: 'キャンセル', variant: 'outlined', onPress: () => setConfirm(null) },
            { label: '削除', variant: 'danger', onPress: () => void deleteEverywhere() },
          ]}
        />
      )}
    </DialogLayer>
    </>
  );

  // The iPhone's list draws the card itself: our own cards inside it have no border of their own.
  const flat = Platform.OS === 'ios' ? s.flat : undefined;
  const failed = (what: string) => `${what}できませんでした。通信を確認して、もう一度試してください。`;

  return (
    <SettingsPage after={dialogs}>
      <SettingsSection
        title={inStack ? 'この端末の鍵' : 'この端末のアカウント'}
        footer={`${protectedByPasskey ? 'パスキーで守っています' : Platform.OS === 'web' ? '秘密鍵はこのブラウザの中だけに保存しています' : '秘密鍵はこの端末の中だけに保存しています'}。`}>
        {inStack ? null : (
          <CustomRow>
            <AccountList flat={Platform.OS === 'ios'} />
          </CustomRow>
        )}
        {protectedByPasskey && passkeyStore ? <ValueRow label="パスキーの保存先" value={passkeyStore} /> : null}
        {inStack && !(protectedByPasskey && passkeyStore) ? <ValueRow label="保存場所" value={protectedByPasskey ? 'パスキー' : Platform.OS === 'web' ? 'このブラウザ' : 'この端末'} /> : null}
      </SettingsSection>

      <SettingsSection
        title="ログイン中の端末"
        footer={[askFailed && 'ログアウトできませんでした。通信を確認して、もう一度試してください。', 'ほかの端末は、次にTegamiを開いた時にログアウトします。']}>
        {rows.map((d) => (
          <PersonRow
            key={d.id}
            testID={`device-${d.id === thisDeviceId ? 'this' : d.id}`}
            label={d.n}
            detail={usedAt(d.at)}
            side={d.id === thisDeviceId ? 'この端末' : deviceLogoutAsked[d.id] && deviceLogoutAsked[d.id] >= d.at - 5 ? '次に開いた時にログアウト' : undefined}
            actionLabel={d.id === thisDeviceId || (deviceLogoutAsked[d.id] && deviceLogoutAsked[d.id] >= d.at - 5) ? undefined : 'ログアウト'}
            actionAriaLabel={`${d.n}からログアウト`}
            onAction={() => setLogoutOf({ id: d.id, n: d.n })}
          />
        ))}
      </SettingsSection>

      <SettingsSection
        title="アカウントの復旧"
        footer={[
          !newCode && recoveryOn && '更新すると、前のコードは使えなくなります。',
          recoveryBehind && !newCode && '友だちや設定の最新の変更を、まだ復旧用に保存できていません。通信を確認してください。',
          recoveryFailed === 'make' && '復旧コードを作れませんでした。通信を確認して、もう一度試してください。',
          recoveryFailed === 'off' && '復旧コードを削除できませんでした。通信を確認して、もう一度試してください。',
        ]}>
        {newCode ? (
          <CustomRow>
            <View style={[s.card, s.transfer, flat]}>
              <Text style={s.code} selectable testID="recovery-code">
                {newCode}
              </Text>
              <Pressable style={s.inlineBtn} onPress={copyCode} role="button">
                <Text style={s.action}>{codeCopied ? 'コピーしました' : 'コードをコピー'}</Text>
              </Pressable>
              <Text style={s.warn}>このコードを見られるのは今だけです。パスワード管理アプリか紙に保管してください。</Text>
              <Text style={s.warn}>このコードは誰にも見せないでください。なくすと、Tegamiでもアカウントを戻せません。</Text>
              <Pressable style={s.inlineBtn} onPress={() => setNewCode(null)} role="button">
                <Text style={s.action}>保管しました</Text>
              </Pressable>
            </View>
          </CustomRow>
        ) : recoveryOn ? (
          [
            <TextRow key="on">端末をすべて失っても、復旧コードで戻せます</TextRow>,
            <ActionRow key="renew" label="コードを更新" onPress={makeCode} disabled={recoveryBusy} />,
            <ActionRow key="off" label="復旧コードを削除" onPress={stopRecovery} disabled={recoveryBusy} />,
          ]
        ) : (
          <ActionRow label="復旧コードを作る" onPress={makeCode} disabled={recoveryBusy} />
        )}
        <LinkRow label="秘密鍵を書き出す" onPress={() => go('/settings/export-key')} />
      </SettingsSection>

      <SettingsSection footer={[deleteFailed && failed('アカウントを削除'), moveFailed && (moveFailed === 'unsent' ? 'まだ送っていないメッセージがあります。送り終わってから、もう一度試してください。' : failed('引っ越しを始める'))]}>
        {inStack ? null : <ActionRow label="ログアウト" danger onPress={() => setLoggingOut(true)} disabled={deleting} />}
        <ActionRow label={moving ? '引っ越しています' : '新しいアカウントに引っ越す'} danger onPress={() => setConfirm('move')} disabled={deleting || moving} />
        <ActionRow label={deleting ? '削除しています' : 'アカウントを削除'} danger onPress={() => setConfirm('everywhere')} disabled={deleting} />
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
    code: { fontSize: 20, color: c.text, fontWeight: '600', letterSpacing: 1, textAlign: 'center', fontFamily: 'monospace' },
    warn: { fontSize: 13, color: c.text, lineHeight: 20, textAlign: 'center' },
  });
