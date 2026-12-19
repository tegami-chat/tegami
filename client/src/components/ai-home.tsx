import { useEffect, useState } from 'react';

import { MenuSheet } from '@/components/menu-sheet';
import { ActionRow, LinkRow, SettingsPage, SettingsSection, SwitchRow, cardRow } from '@/components/settings-ui';
import { customTotal } from '@/lib/ai-custom';
import { setAiMarkAll, useAiMark } from '@/lib/ai-mark';
import { AI_LEVEL_SHORT, effectiveLevel, useAiPermissions } from '@/lib/ai-permissions';
import { useAiAlive } from '@/lib/ai-alive';
import { useRefreshOnFocus } from '@/lib/focus-refresh';
import { PHONE_AI_TAG, usePhoneAiName, usePhoneKeySaved } from '@/lib/phone-ai/ask';
import { desktopBridge, useDesktopAiWarning } from '@/lib/desktop-bridge';
import { useGo, useInPageStack } from '@/lib/page-nav';
import { closeSettingsWindow } from '@/lib/settings-window';
import { displayName, isMyAi, useTegami } from '@/lib/tegami';

/** One of my AIs: its name, and whether it is running now. */
const AiRow = cardRow(function AiRow({ pubkey, name }: { pubkey: string; name: string }) {
  const state = useAiAlive(pubkey);
  const go = useGo();
  return (
    <LinkRow
      icon="smart-toy"
      symbol="sparkles"
      label={name}
      value={state ? (state === 'online' ? '動いている' : '止まっている') : undefined}
      onPress={() => go({ pathname: '/ai/mine/[id]', params: { id: pubkey } })}
    />
  );
});

/** The way to the desktop app's own screen for the friend AIs on this computer (nothing of an account is read for it). */
export function DesktopAiRow() {
  const openDesktopAi = desktopBridge()?.openAi;
  const desktopTrouble = useDesktopAiWarning();
  if (typeof openDesktopAi !== 'function') return null;
  return (
    <LinkRow
      icon="computer"
      label="このパソコンの友だちAI"
      value={desktopTrouble ? '問題があります' : undefined}
      testID="desktop-ai-row"
      onPress={() => {
        closeSettingsWindow();
        openDesktopAi('home');
      }}
    />
  );
}

/**
 * AI: my own AIs, what all of them may do, and the way to stop them all. Every screen that has the AI
 * screens (the AI tab, the desktop rail's AI page) also holds whether the other person's AI may read
 * what I send (`othersAi`), so no AI row is left in the settings; the public browser version has no
 * AI screen and keeps that switch in the privacy page.
 */
export function AiHome({ othersAi = false }: { othersAi?: boolean }) {
  const go = useGo();
  // In the settings window of the desktop layout: friend AIs are added from the add-a-friend screen, and the desktop app's own screen opens from here.
  const inWindow = useInPageStack();
  const openDesktopAi = desktopBridge()?.openAi;
  const p = useAiPermissions();
  const m = useAiMark();
  const { contacts, stopAi, aiStopped, resumeAi, seenAiWidened, myNoAi, setMyNoAi } = useTegami();
  const phoneKey = usePhoneKeySaved();
  const phoneName = usePhoneAiName();
  const [adding, setAdding] = useState(false);
  const mine = contacts.filter(isMyAi);
  const level = effectiveLevel(p, { layer: 'all' });
  const { tick } = useRefreshOnFocus();
  const custom = customTotal(p, m, tick);
  useEffect(() => seenAiWidened(), [seenAiWidened]);

  return (
    <SettingsPage after={
        adding ? (
          <MenuSheet
            onClose={() => setAdding(false)}
            items={[
              { label: 'APIキーで追加', testID: 'add-ai-key', onPress: () => { setAdding(false); go('/ai/phone'); } },
              { label: 'デスクトップ版で追加', testID: 'add-ai-desktop', onPress: () => {
                  setAdding(false);
                  const open = desktopBridge()?.openAi;
                  if (typeof open === 'function') open('add');
                  else go('/ai/desktop-needed');
                },
              },
            ]}
          />
        ) : null
      }>
      {(!inWindow || mine.length > 0 || phoneName || typeof openDesktopAi === 'function') && (
      <SettingsSection title="友だちAI">
        {mine.map((x) => (
          <AiRow key={x.pubkey} pubkey={x.pubkey} name={displayName(x)} />
        ))}
        {phoneName && <LinkRow icon="smart-toy" symbol="sparkles" label={phoneName} value={PHONE_AI_TAG} testID="ai-tab-phone-row" onPress={() => go('/ai/phone')} />}
        {inWindow && <DesktopAiRow />}
        {!inWindow && <LinkRow icon="add" symbol="plus" label="友だちAIを追加" testID="add-ai-row" onPress={() => setAdding(true)} />}
      </SettingsSection>
      )}

      <SettingsSection title="すべての友だちAIの設定">
        <LinkRow label="AIに任せること" value={AI_LEVEL_SHORT[level]} testID="ai-level-row" onPress={() => go('/ai/level?layer=all')} />
        <SwitchRow label="AIが書いたと表示する" value={m.all} onChange={setAiMarkAll} />
        <LinkRow label="個別の設定" value={`${custom}件`} onPress={() => go('/ai/custom')} />
        <LinkRow label="AIがしたことの記録" onPress={() => go('/ai/log')} />
      </SettingsSection>

      {othersAi && (
        <SettingsSection
          title="相手のAI"
          footer="オンにすると、新しいトークでは、相手が使っている公式のTegamiは、あなたのメッセージを下書きなどでAIに渡しません。今あるトークは、トークの情報で決めます。改造したアプリには効きません。">
          <SwitchRow label="新しいトークで相手のAIに読ませない" value={myNoAi} onChange={(on) => void setMyNoAi(on).catch(() => {})} />
        </SettingsSection>
      )}

      {/* Hidden only when there is no AI of mine (not even the phone AI's key) and nothing is allowed: then there is nothing to stop. */}
      {(mine.length > 0 || phoneKey || level !== 'none' || aiStopped) && (
        <SettingsSection>
          {aiStopped ? (
            <ActionRow label="すべての友だちAIを再開する" onPress={() => void resumeAi()} />
          ) : (
            <ActionRow label="すべての友だちAIを止める" danger onPress={() => void stopAi()} />
          )}
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
