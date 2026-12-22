// Screens that open in a small stack of their own, not in the router's: the settings window and the
// chat info column of the desktop layout (components/page-stack.tsx). The same screens are routes on a phone and in a
// narrow window, so each screen asks here whether it sits in such a stack and falls back to the router when it does not.
import { Stack, router, useFocusEffect, type Href } from 'expo-router';
import { createContext, useCallback, useContext, useEffect, useId } from 'react';

import { claimMove } from '@/lib/one-move';

/** Where to go: an address with an optional query ('/ai/level?layer=all'), or a pathname with parameters. */
export type To = string | { pathname: string; params?: Record<string, string | undefined> };

export type PageNav = {
  push: (to: To) => void;
  back: () => void;
  setTitle: (title: string | undefined) => void;
};

export const PageNavContext = createContext<PageNav | null>(null);

/** The address and the parameters of a destination, however it was written. */
export function parseTo(to: To): { path: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  if (typeof to === 'string') {
    const [path, query = ''] = to.split('?');
    new URLSearchParams(query).forEach((v, k) => {
      params[k] = v;
    });
    return { path, params };
  }
  for (const [k, v] of Object.entries(to.params ?? {})) if (v !== undefined) params[k] = v;
  return { path: to.pathname, params };
}

/** Opens a screen: in the stack when there is one, over the others by the router otherwise. */
export function useGo(): (to: To) => void {
  const nav = useContext(PageNavContext);
  const id = useId();
  return useCallback(
    (to: To) => {
      if (nav) nav.push(to);
      else if (claimMove(id)) router.push(to as unknown as Href);
    },
    [nav, id],
  );
}

/** Back one screen: in the stack when there is one, by the router otherwise. */
export function useBack(): () => void {
  const nav = useContext(PageNavContext);
  return useCallback(() => {
    if (nav) nav.back();
    else if (router.canGoBack()) router.back();
  }, [nav]);
}

/** Whether this screen is in a stack of its own (not a route). */
export function useInPageStack(): boolean {
  return useContext(PageNavContext) !== null;
}

/** The title of the screen: the stack's own header in a stack, the route's header otherwise. */
export function PageTitle({ title }: { title: string }) {
  const nav = useContext(PageNavContext);
  const set = nav?.setTitle;
  useEffect(() => {
    set?.(title);
  }, [set, title]);
  return nav ? null : <Stack.Screen options={{ title }} />;
}

/**
 * Runs when the screen comes to the front: a route's focus, or the screen being shown in a stack (a stack draws only
 * the screen on top, so going back draws the one below again, and it runs again).
 */
export function useScreenFocus(effect: () => void | (() => void)) {
  const nav = useContext(PageNavContext);
  // Whether a screen is in a stack never changes while it is shown, so the hooks below are always the same ones.
  /* eslint-disable react-hooks/rules-of-hooks */
  if (nav) useEffect(effect, []);
  else useFocusEffect(useCallback(effect, []));
  /* eslint-enable react-hooks/rules-of-hooks */
}
