// A stack of screens of its own, drawn in one place of the desktop layout (the settings window's right side, the chat info
// column): the root first, a screen pushed over it replaces it, and the arrow at the top left goes back. Only the
// screen on top is drawn, so the one below is drawn again (fresh) when it comes back.
import { router } from 'expo-router';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { BackButton } from '@/components/back-button';
import { PAGES } from '@/components/page-registry';
import { Palette, usePalette } from '@/constants/theme';
import { PageNavContext, parseTo, type PageNav, type To } from '@/lib/page-nav';

type Entry = { path: string; params: Record<string, string> };

/**
 * `root` is drawn while nothing is pushed. `header` draws the bar over a pushed screen (the default is an arrow and the
 * title); the settings window draws its own, so it gets the state. `onLeave` runs before a screen that is not in the
 * stack (a chat, say) is opened by the router.
 */
export function PageStack({
  root,
  first,
  header,
  onLeave,
}: {
  root: ReactNode;
  /** A screen to show straight away (an address that was opened). */
  first?: To;
  header?: (state: { depth: number; title: string; back: () => void }) => ReactNode;
  onLeave?: () => void;
}) {
  const c = usePalette();
  const s = styles(c);
  const [stack, setStack] = useState<Entry[]>(() => {
    if (!first) return [];
    const e = parseTo(first);
    return PAGES[e.path] ? [e] : [];
  });
  const [title, setTitle] = useState<string | undefined>(undefined);

  const push = useCallback(
    (to: To) => {
      const e = parseTo(to);
      if (!PAGES[e.path]) {
        onLeave?.();
        router.push(to as unknown as Parameters<typeof router.push>[0]);
        return;
      }
      setTitle(undefined);
      setStack((st) => [...st, e]);
    },
    [onLeave],
  );
  const back = useCallback(() => {
    setTitle(undefined);
    setStack((st) => st.slice(0, -1));
  }, []);
  const nav = useMemo<PageNav>(() => ({ push, back, setTitle }), [push, back]);

  const top = stack[stack.length - 1];
  const page = top ? PAGES[top.path] : undefined;
  const Page = page?.component;
  const shownTitle = title ?? page?.title ?? '';
  const bar = header ? (
    header({ depth: stack.length, title: shownTitle, back })
  ) : Page ? (
    <View style={s.bar}>
      <BackButton onPress={back} />
      <Text style={s.title} numberOfLines={1} role="heading">
        {shownTitle}
      </Text>
    </View>
  ) : null;

  return (
    <PageNavContext.Provider value={nav}>
      {bar}
      <View style={s.fill}>{Page ? <Page key={stack.length} {...top.params} /> : root}</View>
    </PageNavContext.Provider>
  );
}

const styles = (c: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, minHeight: 0 },
    bar: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 56, paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
    title: { flex: 1, fontSize: 16, fontWeight: '600', color: c.text },
  });
