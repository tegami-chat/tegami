import { getPublicKey } from 'nostr-tools/pure';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Image, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';

import { AccountList, LogoutFlow, accountName, goToAccount } from '@/components/account-list';
import { ThemeSwitch } from '@/components/theme-switch';
import { Palette, usePalette } from '@/constants/theme';
import { report } from '@/lib/crash';
import { aiFeaturesShown } from '@/lib/features';
import { useWide } from '@/lib/layout';
import { getPendingMove } from '@/lib/move';
import { accounts, accountWithKey, adding, cancelAdd, readyAccounts } from '@/lib/accounts';
import { useInsets } from '@/lib/insets';
import { RELAYS } from '@/lib/relays';
import { openScope, storageAccount } from '@/lib/storage';
import { StorageUnreadable } from '@/lib/store-names';
import { useTegami } from '@/lib/tegami';
import { dropRestoredKeys, isUnreachable, restoreFromCode, setRestoredKeys } from '@/lib/recovery';
import { restoreWithPasskey } from '@/lib/passkey-login';
import { arrival, bundleSecret, receiveTransfer, takeLinkKey, transferKey, type Bundle } from '@/lib/transfer';
import { type Ceremony, PasskeyUnsupportedError, evaluateBoth, passkeysAvailable } from '@/lib/vault';

// A cancelled or timed-out passkey prompt is not an error worth showing.
function isCancel(e: unknown) {
  return e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');
}

const UNREADABLE = 'この端末に保存した内容を読み込めませんでした。もう一度お試しください。';

type Moving = { state: 'fetching' } | { state: 'ready'; bundle: Bundle } | { state: 'failed' };

/** First screen (no account yet) and the unlock screen (account protected by a passkey). */
export function Gate({ locked }: { locked: boolean }) {
  const c = usePalette();
  const s = styles(c);
  const { start, startWithoutPasskey, unlock, unlockWithRecovery, protectedByPasskey, passkeyStore, passkeyAttachment } = useTegami();
  const wide = useWide();
  const [key, setKey] = useState(() => (locked ? null : takeLinkKey()));
  // A move to a new key (lib/move.ts) arrives here like an account received from another device.
  const [moving, setMoving] = useState<Moving | null>(() => {
    const p = getPendingMove(storageAccount());
    return p ? { state: 'ready', bundle: p.bundle } : key ? { state: 'fetching' } : null;
  });
  // Pasting the link by hand: an iPhone Home Screen app keeps its own storage, and a
  // scanned QR code opens Safari, so the link has to be pasted into the app itself.
  const [pasting, setPasting] = useState(() => {
    // Sent here by the invite screen's 「ほかの端末から受け取る」: open the paste field at once.
    const sent = !locked && arrival.pasting;
    arrival.pasting = false;
    return sent;
  });
  const [pasted, setPasted] = useState('');
  // This device was logged out from another one: said once, on the first screen that follows.
  const [loggedOutByOther] = useState(() => {
    const v = !locked && arrival.loggedOut;
    arrival.loggedOut = false;
    return v;
  });

  function receivePasted() {
    const k = transferKey(pasted);
    setPasting(false);
    setPasted('');
    if (!k) return setMoving({ state: 'failed' });
    setKey(k);
    setMoving({ state: 'fetching' });
  }
  // Restoring with a recovery code after losing every device.
  const [restoring, setRestoring] = useState<null | 'input' | 'checking' | 'failed' | 'network' | 'other' | 'passkey' | 'unreadable'>(null);
  const [code, setCode] = useState('');
  // The lock screen's way out: this device forgets the account (the key is not open, so no recovery code can be shown).
  const [loggingOut, setLoggingOut] = useState(false);

  // The account this screen was opened for. What waits below (the relay, a passkey) can end after a switch
  // (cancelling an added account): then it changes nothing.
  const [scope] = useState(openScope);

  // A second press before the screen has been drawn again must not start a second run, whichever button it was.
  const starting = useRef(false);

  async function restore() {
    if (starting.current) return;
    starting.current = true;
    // The other buttons wait on the same guard: they look off meanwhile.
    setBusy(true);
    setRestoring('checking');
    try {
      const { bundle, keys } = await restoreFromCode(code);
      if (!scope.alive()) return;
      if (locked) {
        // The lock screen of an account: only a code for this very account opens it.
        try {
          await unlockWithRecovery(bundle, keys);
          setCode('');
          setRestoring(null);
        } catch (e) {
          setRestoring(e instanceof StorageUnreadable ? 'unreadable' : (e as Error)?.message === 'other-account' ? 'other' : 'passkey');
        }
        return;
      }
      setRestoredKeys(keys, getPublicKey(bundleSecret(bundle)), scope.id);
      setCode('');
      setRestoring(null);
      setMoving({ state: 'ready', bundle });
    } catch (e) {
      setRestoring(isUnreachable(e) ? 'network' : 'failed');
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }
  const moved = moving?.state === 'ready' ? moving.bundle : undefined;
  // The account received is one this device already has: switch to it instead.
  const twin = moved ? accountWithKey(getPublicKey(bundleSecret(moved))) : undefined;
  // Adding another account: the person can go back to the one they were using. Where the rail shows, the rail is the way back.
  const canCancel = !locked && adding() && !wide;
  const [switching, setSwitching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [failed, setFailed] = useState(false);
  // What is kept on this device could not be read (or written): not the passkey's doing.
  const [unreadable, setUnreadable] = useState(false);
  // Password managers (Bitwarden etc.) often catch the passkey prompt and cannot
  // find a passkey saved by the OS. After one miss, say where the passkey lives.
  const [missed, setMissed] = useState(false);

  useEffect(() => {
    if (!key) return;
    let alive = true;
    receiveTransfer(RELAYS, key).then(
      (bundle) => alive && setMoving({ state: 'ready', bundle }),
      () => alive && setMoving({ state: 'failed' }),
    );
    return () => {
      alive = false;
    };
  }, [key]);

  // Logging in with a passkey that already has this account (browser): the passkey that was used, until the account opens.
  const [loginPasskey, setLoginPasskey] = useState<Ceremony | null>(null);
  const [loginFailed, setLoginFailed] = useState<null | 'guide' | 'network'>(null);

  /** Switched away while waiting: no error is carried to the next screen, nor the note that an account came in. */
  function dropped() {
    if (scope.alive()) return false;
    arrival.moved = false;
    return true;
  }

  async function login() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setFailed(false);
    setUnreadable(false);
    setLoginFailed(null);
    try {
      const passkey = await evaluateBoth();
      scope.check();
      const r = await restoreWithPasskey(passkey.prf2);
      scope.check();
      if (!r.ok) {
        setLoginFailed(r.reason === 'network' ? 'network' : 'guide');
        return;
      }
      setRestoredKeys(r.keys, getPublicKey(bundleSecret(r.bundle)), scope.id);
      arrival.moved = true;
      // An account this device already has: the switch screen below, not a second copy.
      if (accountWithKey(getPublicKey(bundleSecret(r.bundle)))) {
        setLoginPasskey(passkey);
        setMoving({ state: 'ready', bundle: r.bundle });
        return;
      }
      await start(r.bundle, passkey);
    } catch (e) {
      if (dropped()) return;
      if (e instanceof StorageUnreadable) setUnreadable(true);
      else if (e instanceof PasskeyUnsupportedError) setLoginFailed('guide');
      else if (!isCancel(e)) setFailed(true);
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  async function beginWithoutPasskey() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setFailed(false);
    setUnreadable(false);
    try {
      if (moved) arrival.moved = true;
      await startWithoutPasskey(moved);
    } catch (e) {
      if (dropped()) return;
      report(e);
      if (e instanceof StorageUnreadable) setUnreadable(true);
      else setFailed(true);
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  async function go() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setFailed(false);
    setUnreadable(false);
    setUnsupported(false);
    try {
      if (moved) arrival.moved = true;
      // The iOS app keeps the key in the Keychain (no passkey screen to get through).
      if (Platform.OS !== 'web' && !locked && !passkeysAvailable()) {
        await startWithoutPasskey(moved);
        return;
      }
      await (locked ? unlock() : start(moved, loginPasskey ?? undefined));
    } catch (e) {
      if (dropped()) return;
      if (e instanceof StorageUnreadable) return setUnreadable(true);
      if (e instanceof PasskeyUnsupportedError && !locked) setUnsupported(true);
      else if (!isCancel(e)) setFailed(true);
      if (locked) setMissed(true);
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  if (moving && moving.state !== 'ready') {
    return (
      <Frame>
        <Icon />
        {moving.state === 'fetching' ? (
          <Text style={s.notice}>ほかの端末から受け取っています</Text>
        ) : (
          <>
            <Text style={s.notice}>このリンクは使えません。リンクは作ってから10分で使えなくなります。元の端末の「設定」→「アカウント」で、もう一度作ってください。</Text>
            <Pressable style={s.secondary} onPress={() => {
                // Starting fresh from a dead link: after starting, go to the chats, not /link.
                arrival.moved = true;
                setMoving(null);
              }} role="button">
              <Text style={s.secondaryText}>新しく始める</Text>
            </Pressable>
          </>
        )}
        {canCancel && (
          <Pressable style={s.quiet} onPress={() => {
              dropRestoredKeys();
              cancelAdd();
            }} role="button">
            <Text style={s.quietText}>キャンセル</Text>
          </Pressable>
        )}
      </Frame>
    );
  }

  return (
    <Frame>
      <Icon />
      {moved ? (
        <Text style={s.promise}>
          {getPendingMove(storageAccount())
            ? '新しいアカウントに引っ越します'
            : moved.myName
              ? `${moved.myName}さんのアカウントを受け取りました`
              : 'アカウントを受け取りました'}
        </Text>
      ) : locked ? (
        <Welcome />
      ) : (
        <Hero />
      )}
      {loggedOutByOther && !moved && <Text style={s.notice}>ほかの端末からログアウトされました</Text>}
      {twin ? (
        <>
          <Text style={s.notice}>{`アカウント「${accountName(twin)}」は、すでにこの端末にあります。`}</Text>
          <Pressable style={({ pressed }) => [s.primary, pressed && s.pressed]} onPress={() => {
              dropRestoredKeys(); // a code for that account must not stay waiting for another one
              goToAccount(twin.id);
            }} role="button">
            <Text style={s.primaryText}>切り替える</Text>
          </Pressable>
        </>
      ) : unsupported ? (
        <>
          <Text style={s.notice}>
            {passkeysAvailable()
              ? 'このパスキーの保存先では、秘密鍵を守れませんでした。下の「いま使えるパスキーの保存先」から選んでください。iPhoneでは「設定」→「一般」→「自動入力とパスワード」で「パスワード」をオンにすると選べるようになります。'
              : Platform.OS === 'web'
                ? 'このブラウザではパスキーを使えません。'
                : 'この端末ではパスキーを使えません。'}
          </Text>
          <Consent />
          {passkeysAvailable() && (
            <Pressable style={({ pressed }) => [s.primary, busy && s.busy, pressed && s.pressed]} onPress={go} disabled={busy} role="button">
              <Text style={s.primaryText}>保存先を選び直す</Text>
            </Pressable>
          )}
          <Pressable style={[s.secondary, busy && s.busy]} onPress={beginWithoutPasskey} disabled={busy} role="button">
            <Text style={s.secondaryText}>パスキーを使わずに始める</Text>
          </Pressable>
          <Text style={s.small}>{Platform.OS === 'web' ? 'パスキーを使わない時は、秘密鍵をこのブラウザの中だけに保存します。' : 'パスキーを使わない時は、秘密鍵をこの端末の中だけに保存します。'}</Text>
        </>
      ) : (
        <>
          {!locked && <Consent />}
          <Pressable style={({ pressed }) => [s.primary, busy && s.busy, pressed && s.pressed]} onPress={go} disabled={busy} role="button">
            <Text style={s.primaryText}>{locked ? 'ロックを解除' : moved ? (Platform.OS === 'web' ? 'この端末で使う' : '同意してこの端末で使う') : Platform.OS === 'web' ? 'アカウントを作成' : '同意してはじめる'}</Text>
          </Pressable>
          {locked && protectedByPasskey && storeLine(passkeyStore, passkeyAttachment) ? <Text style={s.small}>{`パスキーの保存先：${storeLine(passkeyStore, passkeyAttachment)}`}</Text> : null}
          {locked &&
            (restoring ? (
              <View style={s.paste}>
                <TextInput
                  style={s.pasteInput}
                  value={code}
                  onChangeText={(t) => {
                    setCode(t);
                    if (restoring !== 'checking') setRestoring('input');
                  }}
                  placeholder="復旧コード"
                  placeholderTextColor={c.muted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  autoComplete="off"
                  autoFocus
                />
                <Pressable style={[s.secondary, busy && s.busy]} onPress={restore} disabled={!code.trim() || busy} role="button">
                  <Text style={s.secondaryText}>{restoring === 'checking' ? '確認中' : '復旧する'}</Text>
                </Pressable>
                {restoring === 'failed' && <Text style={s.notice}>コードが正しくありません。もう一度確認してください。</Text>}
                {restoring === 'network' && <Text style={s.notice}>通信できませんでした。通信を確認して、もう一度試してください。</Text>}
                {restoring === 'other' && <Text style={s.notice}>この復旧コードは、このアカウントのものではありません。</Text>}
                {restoring === 'unreadable' && <Text style={s.notice}>{UNREADABLE}</Text>}
                {restoring === 'passkey' && <Text style={s.notice}>{'パスキーを作れませんでした。\nもう一度押してください。'}</Text>}
              </View>
            ) : (
              <Pressable style={s.quiet} onPress={() => setRestoring('input')} role="button">
                <Text style={s.quietText}>パスキーを使えない時は復旧コードで戻す</Text>
              </Pressable>
            ))}
          {locked && (
            <Pressable style={s.quiet} onPress={() => setLoggingOut(true)} role="button">
              <Text style={s.quietText}>この端末からログアウト</Text>
            </Pressable>
          )}
          {loggingOut && <LogoutFlow withCode={false} onClose={() => setLoggingOut(false)} />}
          {!locked && !moved && Platform.OS === 'web' && passkeysAvailable() && (
            <Pressable style={({ pressed }) => [s.outlined, busy && s.busy, pressed && s.pressed]} onPress={login} disabled={busy} role="button">
              <Text style={s.outlinedText}>パスキーでログイン</Text>
            </Pressable>
          )}
        </>
      )}
      {failed && <Text style={s.notice}>{'パスキーを使えませんでした。\nもう一度押してください。'}</Text>}
      {unreadable && <Text style={s.notice}>{UNREADABLE}</Text>}
      {loginFailed === 'guide' && <Text style={s.notice}>このパスキーでは、ログインできませんでした。「復旧コードを入力」から、復旧コードで戻してください。</Text>}
      {loginFailed === 'network' && <Text style={s.notice}>通信できませんでした。通信を確認して、もう一度試してください。</Text>}
      {missed && (
        <Text style={s.notice}>
          パスワード管理アプリの画面が出た時は、その画面で「ブラウザや端末のパスキーを使う」を選んでください。
          Tegamiのパスキーは、始めた時に選んだ場所（Windows、iPhone、Googleなど）に保存されています。
        </Text>
      )}
      {!locked && !moved && !unsupported && !twin &&
        (pasting ? (
          <View style={s.paste}>
            <TextInput
              style={s.pasteInput}
              value={pasted}
              onChangeText={setPasted}
              placeholder="ほかの端末で作ったリンクを貼る"
              placeholderTextColor={c.muted}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
            />
            <Pressable style={s.secondary} onPress={receivePasted} disabled={!pasted.trim()} role="button">
              <Text style={s.secondaryText}>受け取る</Text>
            </Pressable>
          </View>
        ) : restoring ? (
          <View style={s.paste}>
            <TextInput
              style={s.pasteInput}
              value={code}
              onChangeText={(t) => {
                setCode(t);
                if (restoring === 'failed') setRestoring('input');
              }}
              placeholder="復旧コード"
              placeholderTextColor={c.muted}
              autoCapitalize="characters"
              autoCorrect={false}
              autoComplete="off"
              autoFocus
            />
            <Pressable style={[s.secondary, busy && s.busy]} onPress={restore} disabled={!code.trim() || busy} role="button">
              <Text style={s.secondaryText}>{restoring === 'checking' ? '確認中' : '復旧する'}</Text>
            </Pressable>
            {restoring === 'failed' && <Text style={s.notice}>コードが正しくありません。もう一度確認してください。</Text>}
            {restoring === 'network' && <Text style={s.notice}>通信できませんでした。通信を確認して、もう一度試してください。</Text>}
          </View>
        ) : (
          <>
            <Pressable style={({ pressed }) => [s.outlined, pressed && s.pressed]} onPress={() => setPasting(true)} role="button">
              <Text style={s.outlinedText}>ほかの端末から受け取る</Text>
            </Pressable>
            <Pressable style={s.quiet} onPress={() => setRestoring('input')} role="button">
              <Text style={s.quietText}>復旧コードを入力</Text>
            </Pressable>
          </>
        ))}
      {locked && !wide && readyAccounts().length > 1 &&
        (switching ? (
          <View style={s.paste}>
            <AccountList add={false} />
          </View>
        ) : (
          <Pressable style={s.quiet} onPress={() => setSwitching(true)} role="button">
            <Text style={s.quietText}>アカウントを切り替える</Text>
          </Pressable>
        ))}
      {canCancel && (
        <Pressable style={s.quiet} onPress={() => {
            dropRestoredKeys();
            cancelAdd();
          }} role="button">
          <Text style={s.quietText}>キャンセル</Text>
        </Pressable>
      )}
      {!locked && !twin && passkeysAvailable() && <PasskeyStores />}
    </Frame>
  );
}

/** The page around every gate screen: Tegami and the light and dark switch on top, as on tegami.chat. */
function Frame({ children }: { children: ReactNode }) {
  const c = usePalette();
  const s = styles(c);
  const insets = useInsets();
  return (
    <View style={[s.page, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <View style={s.top}>
        <View style={s.logo}>
          <Image source={ICON} style={s.logoIcon} aria-hidden />
          <Text style={s.logoText}>Tegami</Text>
        </View>
        <ThemeSwitch />
      </View>
      <ScrollView contentContainerStyle={s.start}>{children}</ScrollView>
    </View>
  );
}

const ICON = require('../../assets/images/icon.png');

function Icon() {
  const c = usePalette();
  const s = styles(c);
  return <Image source={ICON} style={s.icon} aria-hidden />;
}

/** The unlock screen: whose account this is, and that the talks are kept here. */
function Welcome() {
  const s = styles(usePalette());
  const i = accounts();
  const name = i.list.find((a) => a.id === i.current)?.name;
  return (
    <View style={s.hero}>
      <Text style={s.welcome} role="heading" aria-level={1}>{name ? `おかえりなさい、${name}さん` : "おかえりなさい"}</Text>
      <Text style={s.kicker}>トークは暗号化してこの端末に保存しています。</Text>
      <Text style={s.welcomeBody}>パスキーでロックを解除すると、続きから使えます。</Text>
    </View>
  );
}

/**
 * Phone apps only (App Store 1.2): starting means agreeing to the terms. The web version is unchanged.
 * The caller shows it only where a button starts the app; it also hides itself on the web.
 */
function Consent() {
  const s = styles(usePalette());
  if (Platform.OS === 'web') return null;
  return (
    <Text style={s.consent}>
      <Text style={s.consentLink} role="link" onPress={() => void Linking.openURL('https://tegami.chat/ja/terms')}>利用規約</Text>
      と
      <Text style={s.consentLink} role="link" onPress={() => void Linking.openURL('https://tegami.chat/ja/privacy')}>プライバシーポリシー</Text>
      に同意して始めます。
    </Text>
  );
}

/**
 * Where the passkey is kept, as one line: the store its AAGUID names, else what the passkey said it is when it opened the account
 * (this device, or a phone or a security key; Windows Hello in the Windows desktop app). Nothing when neither is known.
 */
function storeLine(store: string | undefined, attachment: 'platform' | 'cross-platform' | undefined): string | undefined {
  if (store) return store;
  if (attachment === 'cross-platform') return 'スマホかセキュリティキー';
  if (attachment !== 'platform') return undefined;
  const windows = typeof window !== 'undefined' && !!(window as { tegamiDesktop?: unknown }).tegamiDesktop && /Windows/i.test(`${navigator.platform} ${navigator.userAgent}`);
  return windows ? 'Windows Hello' : 'この端末';
}

/** The first lines of tegami.chat: what Tegami is, and the two promises. */
function Hero() {
  const c = usePalette();
  const s = styles(c);
  const wide = useWide();
  // Each promise stays on one line. On a phone the size follows the width so
  // 「トークはあなたのもの。」 (11 characters) fits, as on tegami.chat.
  const { width } = useWindowDimensions();
  const phone = Math.min(30, Math.floor((width - 40) / 11.5));
  const h1 = [s.h1, wide ? s.h1Wide : { fontSize: phone, lineHeight: Math.round(phone * 1.2) }];
  return (
    <View style={s.hero}>
      <Text style={s.kicker}>
        <Text style={s.nostr}>Nostrで動く</Text>オープンソースのメッセージアプリ
      </Text>
      <Text style={h1} role="heading" aria-level={1}>
        トークは
        <Text style={s.green}>あなたのもの。</Text>
      </Text>
      {aiFeaturesShown && (
        <Text style={[h1, s.h1Second]} role="heading" aria-level={1}>
          AIの
          <Text style={s.green}>持ち込み自由。</Text>
        </Text>
      )}
    </View>
  );
}

// Where a passkey can keep Tegami's key. Only stores tried on real devices are listed.
// A store must return the WebAuthn PRF value; Bitwarden saves the passkey but does not.
// Tried: iPhone (Safari, 2026-11-12), Windows Hello (Chrome, 2026-11-11), Bitwarden (Chrome and iPhone, 2026-11-11/12).
const STORES_OK = ['iPhone（iCloudキーチェーン）', 'Windows（Windows Hello）'];
const STORES_PLANNED = ['Bitwarden'];

function PasskeyStores() {
  const c = usePalette();
  const s = styles(c);
  return (
    <View style={s.stores}>
      <Text style={s.storesHeading}>いま使えるパスキーの保存先</Text>
      {STORES_OK.map((name) => (
        <Text key={name} style={s.storesItem}>{name}</Text>
      ))}
      <Text style={[s.storesHeading, s.storesGap]}>対応予定</Text>
      {STORES_PLANNED.map((name) => (
        <Text key={name} style={s.storesItem}>{name}</Text>
      ))}
    </View>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: c.background },
    top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    logo: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    logoIcon: { width: 28, height: 28, borderRadius: 7 },
    logoText: { fontSize: 17, fontWeight: '700', color: c.text },
    start: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 32 },
    icon: { width: 72, height: 72, borderRadius: 18, marginBottom: 24, borderWidth: StyleSheet.hairlineWidth, borderColor: c.line },
    hero: { alignItems: 'center', marginBottom: 32 },
    kicker: { marginTop: 12, fontSize: 14, fontWeight: '500', color: c.muted, textAlign: 'center' },
    nostr: { color: c.nostr },
    h1: { marginTop: 16, fontSize: 40, lineHeight: 46, fontWeight: '700', color: c.text, textAlign: 'center', letterSpacing: -0.5 },
    h1Wide: { fontSize: 52, lineHeight: 60 },
    h1Second: { marginTop: 4 },
    green: { color: c.accent },
    welcome: { fontSize: 24, lineHeight: 32, fontWeight: "700", color: c.text, textAlign: "center" },
    welcomeBody: { marginTop: 4, fontSize: 14, color: c.muted, textAlign: "center" },
    promise: { fontSize: 18, color: c.muted, marginBottom: 32, textAlign: 'center' },
    primary: { backgroundColor: c.accent, borderRadius: 999, height: 52, width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center' },
    primaryText: { color: c.onAccent, fontSize: 17, fontWeight: '600' },
    busy: { opacity: 0.5 },
    // Pressed: the same dip on every button of this screen.
    pressed: { opacity: 0.6 },
    // As easy to see as 「はじめる」: the same size, outlined instead of filled.
    outlined: { borderWidth: 1.5, borderColor: c.accent, borderRadius: 999, height: 52, width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
    outlinedText: { color: c.accent, fontSize: 17, fontWeight: '600' },
    secondary: { paddingVertical: 12, paddingHorizontal: 24 },
    secondaryText: { color: c.accent, fontSize: 15, fontWeight: '600' },
    quiet: { paddingVertical: 6, paddingHorizontal: 24 },
    quietText: { color: c.muted, fontSize: 14 },
    small: { fontSize: 12, color: c.muted, textAlign: 'center', maxWidth: 320 },
    consent: { fontSize: 12, color: c.muted, textAlign: 'center', maxWidth: 340, lineHeight: 20, marginBottom: 4 },
    consentLink: { color: c.accent, textDecorationLine: 'underline' },
    notice: { fontSize: 14, color: c.muted, textAlign: 'center', maxWidth: 320, lineHeight: 22 },
    paste: { width: '100%', maxWidth: 320, alignItems: 'center', gap: 4 },
    pasteInput: {
      width: '100%',
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.line,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 14,
      color: c.text,
    },
    stores: { marginTop: 16, width: '100%', maxWidth: 320, alignItems: 'center', paddingVertical: 16, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    storesHeading: { fontSize: 12, color: c.muted, marginBottom: 2, textAlign: 'center' },
    storesGap: { marginTop: 10 },
    storesItem: { fontSize: 13, color: c.muted, lineHeight: 20, textAlign: 'center' },
  });
