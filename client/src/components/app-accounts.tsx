import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { LogoutFlow, accountName, startAddingAccount } from '@/components/account-list';
import { Avatar } from '@/components/avatar';
import { Badge } from '@/components/chat-row';
import { useOpenAccount } from '@/components/open-account';
import { SettingsPage, SettingsSection } from '@/components/settings-ui';
import { Palette, usePalette } from '@/constants/theme';
import { readyAccounts, useAccounts, useNewMarks, type AccountEntry } from '@/lib/accounts';
import { useDesktopLocked } from '@/lib/desktop-bridge';
import type { PressState } from '@/lib/layout';

/**
 * The accounts on this device, as the app's settings show them: a click opens one (the lock screen of a locked one is its login),
 * and each can be logged out of this device. `locked`: no account is open (a lock screen, the first screen), where only opening is offered.
 */
export function AppAccounts({ locked = false, adding }: { locked?: boolean; adding?: 'starting' | 'registering' }) {
  const c = usePalette();
  const s = styles(c);
  const index = useAccounts();
  const lockedMap = useDesktopLocked();
  const marks = useNewMarks();
  const open = useOpenAccount(adding);
  const [removing, setRemoving] = useState<AccountEntry | null>(null);
  const list = readyAccounts(index).filter((a) => !adding || a.id !== index.current);
  return (
    <SettingsPage>
      <SettingsSection>
        <View style={s.card}>
          {list.map((a, i) => {
            const name = accountName(a);
            const current = !adding && a.id === index.current;
            // Known only through notifications: an account without them never shows it.
            const fresh = !current && a.pubkey ? (marks[a.pubkey] ?? 0) : 0;
            const needsLogin = !!lockedMap?.[a.id] || (locked && current);
            return (
              <View key={a.id} style={[s.rowWrap, i > 0 && s.line]}>
                <Pressable
                  role="button"
                  aria-label={current ? `${name}（使用中）` : fresh ? `${name}（未読 ${fresh}件）` : name}
                  style={({ hovered }: PressState) => [s.row, hovered && s.hover]}
                  onPress={() => void open(a)}>
                  <Avatar name={name} size={36} />
                  <Text style={s.name} numberOfLines={1}>
                    {name}
                  </Text>
                  {fresh > 0 && <Badge count={fresh} />}
                  {needsLogin ? <Text style={s.action}>ログイン</Text> : current ? <Text style={s.note}>使用中</Text> : null}
                </Pressable>
                {!locked && (
                  <Pressable style={s.logout} role="button" aria-label={`ログアウト（${name}）`} onPress={() => setRemoving(a)}>
                    <Text style={s.logoutText}>ログアウト</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
          <Pressable
            role="button"
            aria-label="アカウントを追加"
            style={({ hovered }: PressState) => [s.row, list.length > 0 && s.line, hovered && s.hover]}
            onPress={() => {
              if (adding) return;
              startAddingAccount();
            }}>
            <Text style={s.add}>アカウントを追加</Text>
          </Pressable>
        </View>
        {removing && <LogoutFlow id={removing.id} withCode={removing.id === index.current} onClose={() => setRemoving(null)} />}
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    card: { backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.line, width: '100%', overflow: 'hidden' },
    rowWrap: { flexDirection: 'row', alignItems: 'center' },
    row: { flexGrow: 1, flexShrink: 1, minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
    hover: { backgroundColor: c.hover },
    line: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    name: { flex: 1, fontSize: 16, color: c.text },
    note: { fontSize: 13, color: c.muted },
    action: { fontSize: 15, color: c.accent, fontWeight: '600' },
    add: { fontSize: 16, color: c.accent, fontWeight: '600' },
    logout: { minWidth: 44, minHeight: 44, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
    logoutText: { fontSize: 15, color: c.danger, fontWeight: '600' },
  });
