import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';

/**
 * Draws the screen again each time it comes back to the front, and gives a function to draw it by hand.
 * For what a screen reads from storage that does not tell it about changes (a chat's answer about being read).
 */
export function useRefreshOnFocus(): (() => void) & { tick: number } {
  const [tick, set] = useState(0);
  useFocusEffect(
    useCallback(() => {
      set((n) => n + 1);
    }, []),
  );
  const refresh = useCallback(() => set((n) => n + 1), []);
  // The tick goes into what the screen reads, so the React Compiler does not keep an old answer.
  return Object.assign(refresh, { tick });
}
