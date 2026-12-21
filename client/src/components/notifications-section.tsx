import { useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { SettingsSection, SwitchRow, ValueRow } from '@/components/settings-ui';
import { pushState, refreshPushState, type PushState } from '@/lib/push';
import { useTegami } from '@/lib/tegami';

/** The switch for notifications, with what stops it from working in this browser or on this device. */
export function NotificationsSection() {
  const { setNotifications } = useTegami();
  const [push, setPush] = useState<PushState>(() => pushState());
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFailed, setPushFailed] = useState(false);
  // On the iPhone the permission is read from iOS: when this opens and when the app comes back to the front.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const check = () => void refreshPushState().then(setPush);
    check();
    const sub = AppState.addEventListener('change', (s) => s === 'active' && check());
    return () => sub.remove();
  }, []);
  async function togglePush(on: boolean) {
    setPushBusy(true);
    setPushFailed(false);
    try {
      setPush(await setNotifications(on));
    } catch {
      setPushFailed(true);
      setPush(pushState());
    } finally {
      setPushBusy(false);
    }
  }
  const pushUsable = push !== 'needs-home-screen' && push !== 'unsupported';

  return (
    <SettingsSection
      footer={[
        Platform.OS === 'web' && push === 'needs-home-screen' && 'iPhoneでは、Safariの共有ボタンから「ホーム画面に追加」を選び、ホーム画面のTegamiから開くと通知を使えます。',
        push === 'unsupported' && Platform.OS === 'web' && 'このブラウザでは通知を使えません。',
        Platform.OS === 'web' && push === 'denied' && '通知が許可されていません。ブラウザか端末の設定で、Tegamiの通知を許可してください。',
        Platform.OS === 'ios' && push === 'denied' && '通知が許可されていません。iPhoneの「設定」アプリで、Tegamiの通知を許可してください。',
        pushFailed && '通知を設定できませんでした。通信を確認して、もう一度試してください。',
      ]}>
      {pushUsable ? (
        <SwitchRow icon="notifications-none" symbol="bell" label="通知" value={push === 'on'} onChange={togglePush} disabled={pushBusy} />
      ) : (
        <ValueRow icon="notifications-none" symbol="bell" label="通知" value={Platform.OS === 'web' ? '使えません' : 'まだ使えません'} />
      )}
    </SettingsSection>
  );
}
