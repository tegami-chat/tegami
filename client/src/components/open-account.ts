import { goToAccount } from '@/components/account-list';
import { accounts, cancelAdd, removeAccountHere, type AccountEntry } from '@/lib/accounts';
import { desktopBridge, useDesktopAiShown } from '@/lib/desktop-bridge';
import { dropRestoredKeys } from '@/lib/recovery';
import { closeSettingsWindow } from '@/lib/settings-window';

/**
 * What a click on an account of the desktop layout does (the rail's account buttons and the accounts of the app's settings):
 * the settings close, and the account opens (the desktop app shows its own view, a browser switches). `adding`: an account is
 * being added, on its first screen ('starting') or at the check that registers its new key ('registering'), so the click leaves that.
 */
export function useOpenAccount(adding?: 'starting' | 'registering') {
  const aiShown = useDesktopAiShown();
  return async (a: AccountEntry) => {
    closeSettingsWindow();
    if (adding === 'starting') {
      // Leaves the account being added (the desktop app closes its view) for this one.
      dropRestoredKeys();
      cancelAdd(a.id);
      return;
    }
    if (adding === 'registering') {
      // The new key is not registered yet and has nothing in it: it goes, and the account clicked opens.
      await removeAccountHere(accounts().current);
      if (accounts().current !== a.id) {
        const show = desktopBridge()?.showAccount;
        if (typeof show === 'function') show(a.id);
        else goToAccount(a.id);
      }
      return;
    }
    if (aiShown) {
      // The friend AI screen shows beside the rail: any account's button closes it and shows that account.
      const show = desktopBridge()?.showAccount;
      if (typeof show === 'function') show(a.id);
      return;
    }
    // The open account's own button does nothing more.
    if (a.id === accounts().current) return;
    const show = desktopBridge()?.showAccount;
    if (typeof show === 'function') show(a.id);
    else goToAccount(a.id);
  };
}
