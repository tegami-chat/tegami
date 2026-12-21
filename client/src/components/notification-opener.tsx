// After a tap on an iPhone notification: opens the chat of the person who wrote. The notification carries no
// sender, so the chat is chosen here from the messages once they have arrived (lib/push-core.ts pickChat).
// Nothing is drawn.

import { router, usePathname } from 'expo-router';
import { useEffect, useRef } from 'react';

import { useAccounts } from '@/lib/accounts';
import { openChat } from '@/lib/layout';
import { clearPendingOpen, usePendingOpen } from '@/lib/notification-open';
import { pickChat } from '@/lib/push-core';
import { useTegami } from '@/lib/tegami';

/** How long after the account is open to wait for the message before staying where we are. */
const GIVE_UP_MS = 15_000;

/** `ready`: no name screen in front. Put under the open account, where the chats can be shown. */
export function NotificationOpener({ ready }: { ready: boolean }) {
  const { status, me, messages, blocked, readAt, setupAt, syncedAt } = useTegami();
  const { current } = useAccounts();
  const path = usePathname();
  const pending = usePendingOpen();
  // A request for another account waits for the switch to it.
  const mine = pending && pending.accountId === current ? pending : null;
  const armed = !!mine && status === 'open' && ready;
  // Where the person was when the request began to wait: moving away by themselves ends it.
  const startPath = useRef<string | null>(null);
  // Our own move to the list is under way.
  const leaving = useRef(false);

  useEffect(() => {
    if (!armed) {
      startPath.current = null;
      leaving.current = false;
      return;
    }
    startPath.current = path;
    const t = setTimeout(clearPendingOpen, GIVE_UP_MS);
    return () => clearTimeout(t);
    // Only a new request starts the wait again, not a change of path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armed, mine?.tappedAt]);

  useEffect(() => {
    if (armed && !leaving.current && startPath.current !== null && path !== startPath.current) clearPendingOpen();
  }, [armed, path]);

  useEffect(() => {
    if (!armed || !mine) return;
    // Only an answer from the relay after the tap counts as caught up: an older one may be from before the app slept.
    const peer = pickChat(mine, messages, { me, blocked, readAt, setupAt, caughtUp: syncedAt >= mine.tappedAt });
    if (!peer) return;
    const shown = /^\/chat\/([^/]+)/.exec(path)?.[1];
    if (shown !== undefined && (shown === peer || decodeURIComponent(shown) === peer)) {
      clearPendingOpen();
      return;
    }
    // Not on the chat list: go there first and open the chat when it is on screen (in the same moment the
    // move to トーク from another tab is lost), so 戻る leads to the list and no other chat shows meanwhile.
    if (path !== '/') {
      if (leaving.current) return;
      leaving.current = true;
      try {
        if (router.canDismiss()) router.dismissAll();
        router.replace('/');
      } catch {
        // No screens yet: nothing to leave.
      }
      return;
    }
    // Cleared first, so our own move is not taken for the person's.
    clearPendingOpen();
    leaving.current = false;
    openChat(peer);
  }, [armed, mine, messages, me, blocked, readAt, setupAt, syncedAt, path]);

  return null;
}
