// The iPhone's report sheet: the system's page sheet (a Modal with presentationStyle pageSheet, so it
// slides up and the user can swipe it down), holding a SwiftUI Form under a native navigation bar with
// the system's close button. https://docs.expo.dev/versions/v57.0.0/sdk/ui/swift-ui/form/
import { Button, Form, Host, NavigationStack, Picker, Section, Text, Toggle, Toolbar, ToolbarItem } from '@expo/ui/swift-ui';
import { accessibilityIdentifier, disabled, foregroundStyle, labelsHidden, navigationBarTitleDisplayMode, navigationTitle, pickerStyle, tag } from '@expo/ui/swift-ui/modifiers';
import { useMemo, useState } from 'react';
import { Modal, View } from 'react-native';

import { attachNote, REPORT_REASONS, type ReportSheetProps } from '@/components/report-shared';
import { useMode, usePalette } from '@/constants/theme';
import { tapSelect } from '@/lib/haptics';
import { reportMessagesFor, useTegami, type ReportReason } from '@/lib/tegami';

export { REPORT_REASONS };

const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });

/** Sheet for reporting a person or a specific message. */
export function ReportSheet({ peer, messageId, onClose, onRequestBlock }: ReportSheetProps) {
  const c = usePalette();
  const mode = useMode();
  const { messages, blocked, report } = useTegami();
  const isBlocked = blocked.includes(peer);
  const [status, setStatus] = useState<'form' | 'sending' | 'done'>('form');
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [attach, setAttach] = useState(false);
  const [failed, setFailed] = useState(false);

  const attachedCount = useMemo(() => reportMessagesFor(messages, peer, messageId).length, [messages, peer, messageId]);

  async function submit() {
    if (!reason || status === 'sending') return;
    setStatus('sending');
    setFailed(false);
    try {
      await report(peer, reason, attach, messageId);
      setStatus('done');
    } catch {
      setFailed(true);
      setStatus('form');
    }
  }

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" allowSwipeDismissal onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: c.background }} testID="report-sheet">
        <Host style={{ flex: 1 }} colorScheme={mode}>
          <NavigationStack>
            <Toolbar>
              <Form modifiers={[navigationTitle('通報'), navigationBarTitleDisplayMode('inline')]}>
                {status === 'done' ? (
                  <Section title="通報しました">
                    {!isBlocked ? <Button label="ブロックする" role="destructive" onPress={onRequestBlock} /> : <></>}
                    <Button label="閉じる" onPress={onClose} />
                  </Section>
                ) : (
                  <>
                    <Section title="通報する理由">
                      <Picker
                        label="通報する理由"
                        selection={reason || undefined}
                        onSelectionChange={(r: ReportReason) => setReason(r)}
                        modifiers={[pickerStyle('inline'), labelsHidden()]}>
                        {REPORT_REASONS.map(([value, label]) => (
                          <Text key={value} modifiers={[tag(value)]}>
                            {label}
                          </Text>
                        ))}
                      </Picker>
                    </Section>
                    <Section footer={<Text modifiers={[secondary]}>{attachNote(attach, messageId, attachedCount)}</Text>}>
                      <Toggle
                        label="メッセージを添える"
                        isOn={attach}
                        onIsOnChange={(on) => {
                          tapSelect();
                          setAttach(on);
                        }}
                      />
                    </Section>
                    <Section
                      footer={
                        <Text modifiers={[secondary]}>
                          {failed ? '通報したことは相手に伝わりません。\n通信を確認して、もう一度試してください。' : '通報したことは相手に伝わりません。'}
                        </Text>
                      }>
                      <Button label="同意して送信" onPress={submit} modifiers={[disabled(!reason || status === 'sending'), accessibilityIdentifier('report-submit')]} />
                    </Section>
                  </>
                )}
              </Form>
              <Toolbar.Content>
                <ToolbarItem placement="cancellationAction">
                  <Button role="close" onPress={onClose} />
                </ToolbarItem>
              </Toolbar.Content>
            </Toolbar>
          </NavigationStack>
        </Host>
      </View>
    </Modal>
  );
}
