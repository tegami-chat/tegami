// The four facts about an AI friend: the model, the app it runs in, the company that made the
// model, and the kind of AI. Shown as rows under its name on its profile. They are the AI's own
// word (nothing checks them), carried in its connecting link (am, aa, ac, ak) and in the 7th item
// of its "ai" tag as JSON ({m, a, c, k}). An app that does not know them ignores them.

import { aboutOfTag, type AiAbout } from './ai-owner';

export { aboutOfTag };
export type { AiAbout };

const ITEMS: { key: keyof AiAbout; label: string }[] = [
  { key: 'kind', label: 'AIの種類' },
  { key: 'model', label: 'モデル' },
  { key: 'app', label: 'アプリ' },
  { key: 'company', label: '会社' },
];

const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 40) : '');

/** The facts a connecting link carries (am, aa, ac, ak), or undefined. */
export function aboutOfInvite(param: (key: string) => string): AiAbout | undefined {
  return pack({ model: clean(param('am')), app: clean(param('aa')), company: clean(param('ac')), kind: clean(param('ak')) });
}

function pack(a: AiAbout): AiAbout | undefined {
  const out: AiAbout = {};
  for (const { key } of ITEMS) if (a[key]) out[key] = a[key];
  return Object.keys(out).length ? out : undefined;
}

/** The rows to show, in order, only for the facts that are known. */
export function aboutRows(about: AiAbout | undefined): { label: string; value: string }[] {
  return ITEMS.filter(({ key }) => about?.[key]).map(({ key, label }) => ({ label, value: about![key]! }));
}

export const sameAbout = (a: AiAbout | undefined, b: AiAbout | undefined) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
