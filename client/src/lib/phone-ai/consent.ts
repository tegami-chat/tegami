// The owner's permission to send words to an AI company from this phone. It is kept for each
// account, for each company and each use: a reply draft in a friend's chat, or the owner's own
// chat with the AI. The older mark 'ai.phoneNotice' is not read: it was taken without naming a company.

import { k, load, save } from '../storage';
import type { ProviderId } from './key-store';

export type PhoneConsentUse = 'draft' | 'self';

type Consents = Partial<Record<ProviderId, Partial<Record<PhoneConsentUse, boolean>>>>;

function consents(): Consents {
  const c = load<unknown>(k('ai.phoneConsent'), null);
  return c && typeof c === 'object' && !Array.isArray(c) ? (c as Consents) : {};
}

export function phoneConsented(use: PhoneConsentUse, provider: ProviderId): boolean {
  return consents()[provider]?.[use] === true;
}

export function givePhoneConsent(use: PhoneConsentUse, provider: ProviderId) {
  const all = consents();
  save(k('ai.phoneConsent'), { ...all, [provider]: { ...all[provider], [use]: true } });
}
