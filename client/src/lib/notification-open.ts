// The tap on a notification that has not been answered yet: which account it was for, when the notification was
// sent, and when it was tapped. Kept here (not in a component) so it survives the app mounting again on another
// account, a start from the tap, and a tap before the account is open. One request at a time: a new tap replaces it.
import { useSyncExternalStore } from 'react';

import type { NotificationTap } from './push-core';

export type PendingOpen = NotificationTap & { accountId: string; tappedAt: number };

let pending: PendingOpen | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function setPendingOpen(p: PendingOpen) {
  pending = p;
  emit();
}
export function clearPendingOpen() {
  if (!pending) return;
  pending = null;
  emit();
}
export function usePendingOpen(): PendingOpen | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pending,
    () => pending,
  );
}
