// First: the iPhone and Android apps fill in what the browser has (localStorage, crypto).
import '@/lib/platform-setup';
import { Stack, router, usePathname, type ErrorBoundaryProps, type Href } from 'expo-router';
import { useEffect, useRef } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';

import { BackButton } from '@/components/back-button';
import { AiConfirm } from '@/components/ai-confirm';
import { AiProposals } from '@/components/ai-proposals';
import { CallScreen } from '@/components/call-screen';
import { CodeScreen } from '@/components/code-screen';
import { AddingShell, DesktopShell, LockedShell } from '@/components/desktop-shell';
import { Gate } from '@/components/gate';
import { InAppBanner, useFront } from '@/components/in-app-banner';
import { MoveNotice } from '@/components/move-notice';
import { NameGate, useNameAsked } from '@/components/name-gate';
import { NotificationOpener } from '@/components/notification-opener';
import { RegisterGate } from '@/components/register-gate';
import { usePalette } from '@/constants/theme';
import { AccountList, goToAccount } from '@/components/account-list';
import { accountByKey, accounts, adding, readyAccounts, useAccounts } from '@/lib/accounts';
import { desktopBridge } from '@/lib/desktop-bridge';
import { aiFeaturesShown, inAppBannerShown, isAiPage } from '@/lib/features';
import { k, load } from '@/lib/storage';
import { takeOpenRequest } from '@/lib/sw-store';
import { setPendingOpen } from '@/lib/notification-open';
import { CallProvider } from '@/lib/calls';
import { openChatInfo, useWide } from '@/lib/layout';
import { screenArrived } from '@/lib/one-move';
import { openSettingsWindow, settingsTarget } from '@/lib/settings-window';
import { report } from '@/lib/crash';
import { TegamiProvider, useTegami } from '@/lib/tegami';
import { installNotifications, registerServiceWorker, watchNotificationTaps, watchShownNotifications } from '@/lib/push';
import { captureLinkKey } from '@/lib/transfer';

// Before the router reads the address: take a moving link's key out of it.
captureLinkKey();
// Notifications need the service worker in place even while the app is closed.
registerServiceWorker();
// The iPhone app: which notifications are shown while it is open.
installNotifications();

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const c = usePalette();
  useEffect(() => report(error), [error]);
  // The other accounts of this device can still be opened from here: picking one tries again, on that one.
  const index = useAccounts();
  const shown = useRef(index.current);
  useEffect(() => {
    if (shown.current === index.current) return;
    shown.current = index.current;
    void retry();
  }, [index.current, retry]);
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, backgroundColor: c.background, padding: 24 }}>
      <Text style={{ fontSize: 16, color: c.text }}>問題が起きて、画面を表示できませんでした</Text>
      <Pressable onPress={retry} role="button">
        <Text style={{ fontSize: 16, color: c.accent, fontWeight: '600' }}>もう一度</Text>
      </Pressable>
      {readyAccounts(index).some((a) => a.id !== index.current) && (
        <View style={{ width: '100%', maxWidth: 320 }}>
          <AccountList add={false} />
        </View>
      )}
    </View>
  );
}

/** Where 戻る goes when there is no screen behind (a page opened by its address). */
function parentOf(path: string) {
  if (path.startsWith('/ai/')) return '/ai';
  if (path.startsWith('/settings/') || path === '/ai' || path === '/call-network') return '/settings';
  return '/';
}

function StackBackButton() {
  const path = usePathname();
  return <BackButton onPress={() => (router.canGoBack() ? router.back() : router.replace(parentOf(path) as Href))} />;
}

function Shell() {
  const c = usePalette();
  const { status, registration, myName, newCode, dismissNewCode } = useTegami();
  const wide = useWide();
  const [nameAsked, markNameAsked] = useNameAsked();
  const path = usePathname();
  const front = useFront();
  useEffect(() => screenArrived(), [path]);
  // Where the AI screens are hidden, their addresses lead back to the chat list.
  const aiPageHidden = !aiFeaturesShown && isAiPage(path);
  useEffect(() => {
    if (aiPageHidden && status === 'open') router.replace('/' as Href);
  }, [aiPageHidden, status]);
  // The desktop layout shows the settings and the AI settings as a window over the chat list and the chat, not as pages
  // of the main column: an address that was opened or followed (a link, the browser's back) opens the window on its item.
  useEffect(() => {
    if (!wide || status !== 'open' || aiPageHidden) return;
    const search = (globalThis as { location?: { search?: string } }).location?.search ?? '';
    if (path === '/ai/chat') {
      const id = new URLSearchParams(search).get('id');
      router.replace('/' as Href);
      if (id) openChatInfo(id, { pathname: '/ai/chat', params: { id } });
      return;
    }
    // A chat's details address opens the chat with the details column.
    const info = /^\/chat\/([^/]+)\/info$/.exec(path);
    if (info) {
      router.replace('/' as Href);
      openChatInfo(decodeURIComponent(info[1]));
      return;
    }
    const target = settingsTarget(path, search);
    if (!target) return;
    openSettingsWindow(target.item, target.to);
    router.replace('/' as Href);
  }, [wide, status, path, aiPageHidden]);
  // The desktop app's rail marks the accounts that are locked.
  useEffect(() => {
    if (status !== 'loading') desktopBridge()?.reportLocked?.(status === 'locked');
  }, [status]);
  if (status === 'loading') return null;
  // Every screen stays behind the gate until the account is open.
  // Adding an account on a wide screen: the rail stays, so the person can go back to another account.
  if (status !== 'open') {
    if (wide && adding()) return <AddingShell><Gate locked={status === 'locked'} /></AddingShell>;
    // The lock screen of an account: the rail beside it, so the other accounts and アプリの設定 are reachable.
    if (wide && status === 'locked') return <LockedShell><Gate locked /></LockedShell>;
    // The desktop app with no account left: the rail beside the first screen, so the friend AIs and アプリの設定 stay reachable.
    if (wide && typeof desktopBridge()?.openAi === 'function' && readyAccounts().length === 0) return <LockedShell first><Gate locked={false} /></LockedShell>;
    return <Gate locked={status === 'locked'} />;
  }
  // A new account's recovery code comes first: nothing else until the person says they kept it.
  if (newCode) return <CodeScreen code={newCode} onKept={dismissNewCode} />;
  // Not registered with the relay (no invite code): the Turnstile check first.
  if (registration === 'needed' || registration === 'blocked' || registration === 'deleted') {
    return wide && registration === 'needed' && readyAccounts().some((a) => a.id !== accounts().current) ? <AddingShell registering><RegisterGate /></AddingShell> : <RegisterGate />;
  }
  // A new account: ask once for a name (an account moved from another device brings its own).
  // The stored name is read too, because the state fills in a moment after the account opens.
  const named = myName.trim() || load<string>(k('myName'), '').trim();
  // The screens stay mounted under the name screen: an invite link's page must run (it keeps the
  // invite code) before the relay is asked, and a person asked for a name sees nothing else meanwhile.
  const askName = !named && !nameAsked && (registration === 'checking' || registration === 'ok');
  // Desktop: the pages the rail and the list open have no back button (the list stays beside them).
  const top = wide ? { headerLeft: () => null } : {};
  const stack = (
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: c.background },
          headerTintColor: c.text,
          headerShadowVisible: false,
          // The phone apps keep the system's back button and the swipe from the edge;
          // the browser has no such button, so it gets Tegami's own.
          ...(Platform.OS === 'web'
            ? { headerBackVisible: false, headerLeft: () => <StackBackButton /> }
            : { headerBackButtonDisplayMode: 'minimal' as const }),
          contentStyle: { backgroundColor: c.background },
        }}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="add" options={{ title: '友だち追加', ...top }} />
        <Stack.Screen name="connect-ai" options={{ title: '友だちAIを追加', ...top }} />
        <Stack.Screen name="group" options={{ title: 'グループを作る', ...top }} />
        <Stack.Screen name="app-settings" options={{ title: 'アプリの設定', ...top }} />
        <Stack.Screen name="settings/profile" options={{ title: 'プロフィール' }} />
        <Stack.Screen name="settings/account" options={{ title: 'アカウント' }} />
        <Stack.Screen name="settings/export-key" options={{ title: '秘密鍵を書き出す' }} />
        <Stack.Screen name="settings/devices" options={{ title: 'ほかの端末で使う' }} />
        <Stack.Screen name="settings/privacy" options={{ title: 'プライバシー' }} />
        <Stack.Screen name="settings/blocked" options={{ title: 'ブロックした人' }} />
        <Stack.Screen name="settings/talk" options={{ title: 'トーク' }} />
        <Stack.Screen name="settings/terms" options={{ title: '利用規約' }} />
        <Stack.Screen name="settings/policy" options={{ title: 'プライバシーポリシー' }} />
        <Stack.Screen name="accounts" options={{ title: 'アカウント', ...top }} />
        <Stack.Screen name="i" options={{ headerShown: false }} />
        <Stack.Screen name="link" options={{ title: '', headerLeft: () => null }} />
        <Stack.Screen name="strangers" options={{ title: '知らない人から', ...top }} />
        <Stack.Screen name="ai/index" options={{ title: 'AI' }} />
        <Stack.Screen name="ai/mine/[id]" options={{ title: '' }} />
        <Stack.Screen name="ai/level" options={{ title: 'AIに任せること' }} />
        <Stack.Screen name="ai/mark" options={{ title: 'AIが書いたと表示する' }} />
        <Stack.Screen name="ai/chat" options={{ title: 'AI' }} />
        <Stack.Screen name="ai/custom" options={{ title: '個別の設定' }} />
        <Stack.Screen name="ai/log" options={{ title: 'AIがしたことの記録' }} />
        <Stack.Screen name="ai/phone" options={{ title: 'APIキーで追加' }} />
        <Stack.Screen name="ai/phone-chat" options={{ title: 'AI' }} />
        <Stack.Screen name="ai/phone-info" options={{ title: '' }} />
        <Stack.Screen name="ai/desktop-needed" options={{ title: 'デスクトップ版で追加' }} />
        <Stack.Screen name="ai-about/[id]" options={{ title: 'AIの詳しい情報' }} />
        <Stack.Screen name="call-network" options={{ title: '通話の中継' }} />
        {/* The browser draws its own top bar for these two; the phone apps use the system's. */}
        <Stack.Screen name="chat/[peer]" options={{ headerShown: Platform.OS !== 'web', title: '' }} />
        <Stack.Screen name="chat/[peer]/info" options={{ headerShown: Platform.OS !== 'web', title: '' }} />
      </Stack>
  );
  return (
    <CallProvider>
      <View style={{ flex: 1 }}>
        <View style={{ flex: 1 }}>{wide ? <DesktopShell>{stack}</DesktopShell> : stack}</View>
        <MoveNotice />
      </View>
      {askName && (
        <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}>
          <NameGate onDone={markNameAsked} />
        </View>
      )}
      {/* The iPhone: the chat of a tapped notification opens once its message is here. */}
      <NotificationOpener ready={!askName} />
      {/* While the app is open: a message from another chat, for a few seconds at the top. */}
      {inAppBannerShown && <InAppBanner front={front} quiet={askName} />}
      {/* Over every screen: an incoming call shows wherever the person is. */}
      <CallScreen />
      {/* Over every screen: an AI waiting for the user's answer. */}
      {aiFeaturesShown && <AiConfirm />}
      {/* Over every screen: a message my AI wrote for a friend, waiting for 送る. */}
      {aiFeaturesShown && <AiProposals />}
    </CallProvider>
  );
}

export default function RootLayout() {
  // Switching accounts mounts everything again on the other account's storage.
  const { current } = useAccounts();
  // The iPhone: a tapped notification opens its account (NotificationOpener then opens the chat), and the open account's delivered ones are cleared.
  useEffect(
    () =>
      watchNotificationTaps((id, tap) => {
        setPendingOpen({ ...tap, accountId: id, tappedAt: Date.now() });
        if (id !== accounts().current) goToAccount(id);
      }),
    [],
  );
  useEffect(() => watchShownNotifications(), [current]);
  // A notification for another account was tapped: open that account. The service worker
  // sends a message, and also leaves the request in IndexedDB for an app that was asleep
  // (an iPhone Home Screen app in the background) and reads it when it is on screen again.
  useEffect(() => {
    const open = (p: string | null) => {
      const entry = p ? accountByKey(p) : undefined;
      if (entry && entry.id !== accounts().current) goToAccount(entry.id);
    };
    const check = () => void takeOpenRequest().then(open);
    // Coming back to the screen may happen before the service worker has written the
    // request (the tap wakes both at once), so look again a few times for a few seconds.
    let timers: ReturnType<typeof setTimeout>[] = [];
    const checkForAWhile = () => {
      timers.forEach(clearTimeout);
      timers = [0, 400, 1000, 2000, 3500, 6000].map((ms) => setTimeout(check, ms));
    };
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.tegami === 'open') check();
    };
    const onVisible = () => {
      if (globalThis.document?.visibilityState === 'visible') checkForAWhile();
    };
    checkForAWhile();
    sw?.addEventListener('message', onMessage);
    globalThis.document?.addEventListener?.('visibilitychange', onVisible);
    globalThis.addEventListener?.('focus', onVisible);
    globalThis.addEventListener?.('pageshow', onVisible);
    return () => {
      timers.forEach(clearTimeout);
      globalThis.removeEventListener?.('pageshow', onVisible);
      sw?.removeEventListener('message', onMessage);
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      globalThis.removeEventListener?.('focus', onVisible);
    };
  }, []);
  return (
    <TegamiProvider key={current}>
      <Shell />
    </TegamiProvider>
  );
}
