import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { View } from 'react-native';

import { AiHome } from '@/components/ai-home';
import { usePalette } from '@/constants/theme';
import { useWide } from '@/lib/layout';

/**
 * AI (the address; the phone and the narrow browser have the same list as their AI tab). In the
 * desktop layout the list column already shows it (its 友だちAI), so this pane stays empty.
 */
export default function AiScreen() {
  const c = usePalette();
  const wide = useWide();
  if (wide) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.background }}>
        <MaterialIcons name="smart-toy" size={120} color={c.selected} aria-hidden />
      </View>
    );
  }
  return <AiHome othersAi />;
}
