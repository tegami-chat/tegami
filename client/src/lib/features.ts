import { Platform } from 'react-native';

/**
 * Whether the screens for using AI (AI friends, reply drafts, the phone's own AI, approvals,
 * the AI settings) are shown. One switch for all of them.
 *
 * The public browser version shows messaging only. The build variable EXPO_PUBLIC_TEGAMI_AI_FEATURES
 * decides: '0' hides, '1' shows. Without it: the browser hides, the iPhone and Android apps show,
 * and the desktop app's window shows too (its preload marks the page with window.tegamiDesktop).
 *
 * This is not EXPO_PUBLIC_TEGAMI_AI_STAGE (lib/ai-permissions.ts: what an outside AI may be allowed).
 * What protects people from other people's AI stays visible either way: the mark on a received
 * message and the 「AIに読ませない」 mark.
 */
function decide(): boolean {
  const setting = process.env.EXPO_PUBLIC_TEGAMI_AI_FEATURES;
  if (setting === '0') return false;
  if (setting === '1') return true;
  if (Platform.OS !== 'web') return true;
  return typeof window !== 'undefined' && !!(window as { tegamiDesktop?: { desktop?: boolean } }).tegamiDesktop?.desktop;
}

export const aiFeaturesShown: boolean = decide();

/** The in-app banner is the apps': a browser shows its own notification while the page is open too (public/sw.js). */
export const inAppBannerShown = Platform.OS !== 'web' || process.env.EXPO_PUBLIC_TEGAMI_TEST_HOOKS === '1';

/** Pages that exist only to use AI: opened by their address while hidden, they go back to the chat list. */
export function isAiPage(path: string): boolean {
  return path === '/ai' || path.startsWith('/ai/') || path.startsWith('/ai-about') || path === '/connect-ai';
}
