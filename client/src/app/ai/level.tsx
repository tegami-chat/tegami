import { useLocalSearchParams } from 'expo-router';

import { ChoiceRow, SettingsPage, SettingsSection } from '@/components/settings-ui';
import {
  AI_LEVEL_NAME,
  AI_LEVEL_SHORT,
  aiLevelsUpTo,
  effectiveLevel,
  followAbove,
  levelTerm,
  maxAiLevel,
  setAiLevel,
  setLevel,
  useAiPermissions,
  useAiSaveFailed,
  AI_SAVE_FAILED,
  type AiLevel,
  type Scope,
} from '@/lib/ai-permissions';
import { PageTitle } from '@/lib/page-nav';

const TERMS = [
  { value: 'always', label: 'ずっと' },
  { value: 'today', label: '今日だけ' },
  { value: 'hour', label: '1時間だけ' },
] as const;

/** What the footer says about the step above, in the words of the step ("返事の下書きを作る"). */
const ABOVE: Record<AiLevel, string> = { none: '何もさせない', read: 'トークを読むだけ', draft: '返事の下書きを作る', send: '確認してから送る' };

const hhmm = (s: number) => new Date(s * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * What AI may do: one step to pick (not six switches), and for how long. The whole account sets
 * the widest step; an AI or a chat can pick a narrower one, never a wider one.
 */
export default function AiLevelRoute() {
  const { layer, id } = useLocalSearchParams<{ layer: string; id: string }>();
  return <AiLevelScreen layer={layer} id={id} />;
}

export function AiLevelScreen({ layer, id }: { layer?: string; id?: string }) {
  const p = useAiPermissions();
  const failed = useAiSaveFailed();
  const scope: Scope | null = layer === 'all' ? { layer: 'all' } : (layer === 'ai' || layer === 'friend') && id ? { layer, id } : null;
  if (!scope) return null;

  const all = effectiveLevel(p, { layer: 'all' });
  const top = scope.layer === 'all' ? maxAiLevel() : all;
  const upTo = aiLevelsUpTo(top);
  const levels = upTo;
  const own = setLevel(p, scope);
  const term = levelTerm(p, scope);
  const above = scope.layer === 'all' ? null : AI_LEVEL_SHORT[all];
  const hourUntil = (() => {
    const v = scope.layer === 'all' ? p.all : scope.layer === 'ai' ? p.ais[scope.id] : p.friends[scope.id];
    const a = [v?.send, v?.draft, v?.read, v?.contacts].find((x) => x && typeof x === 'object');
    return a && typeof a === 'object' ? a.until : undefined;
  })();

  function pick(lv: AiLevel) {
    setAiLevel(scope!, lv, own && own !== 'none' ? term : 'always');
  }

  return (
    <SettingsPage>
      <PageTitle title="AIに任せること" />
      <SettingsSection
        footer={
          failed
            ? AI_SAVE_FAILED
            : scope.layer !== 'all' && upTo.length < aiLevelsUpTo(maxAiLevel()).length
            ? `すべての友だちAIが「${ABOVE[all]}」になっているため、これより先は選べません`
            : undefined
        }>
        {scope.layer === 'friend' && (
          <ChoiceRow label={`全体と同じ（${above}）`} selected={own === undefined} onPress={() => followAbove(scope as { layer: 'ai' | 'friend'; id: string })} testID="level-follow" />
        )}
        {scope.layer === 'ai' && (
          <ChoiceRow label={`すべての友だちAIと同じ（${above}）`} selected={own === undefined} onPress={() => followAbove(scope as { layer: 'ai' | 'friend'; id: string })} testID="level-follow" />
        )}
        {levels.map((lv) => (
          <ChoiceRow
            key={lv}
            label={scope.layer === 'friend' && lv === 'none' ? 'このトークでは使わない' : AI_LEVEL_NAME[lv]}
            selected={own === lv}
            onPress={() => pick(lv)}
            testID={`level-${lv}`}
          />
        ))}
      </SettingsSection>
      {own && own !== 'none' && (
        <SettingsSection title="許可する期間">
          {TERMS.map((t) => (
            <ChoiceRow
              key={t.value}
              label={t.value === 'hour' && term === 'hour' && hourUntil ? `1時間だけ（${hhmm(hourUntil)}まで）` : t.label}
              selected={term === t.value}
              onPress={() => setAiLevel(scope, own, t.value)}
              testID={`term-${t.value}`}
            />
          ))}
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
