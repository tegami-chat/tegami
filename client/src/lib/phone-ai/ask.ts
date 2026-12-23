// Asking the phone's own AI: the one way every screen does it, so every ask passes the limits
// in guard.ts. The key comes from getKeyStore() and the call goes to the AI company directly.

import { useSyncExternalStore } from 'react';

import { effectiveLevel, getAiPermissions } from '../ai-permissions';
import { findSecret } from '../ai-screen';
import { k, load, save } from '../storage';
import { phoneConsented } from './consent';
import { PhoneAiRefused, phoneAiStopped, phoneMayAsk, plainReply, recordPhoneAsk } from './guard';
import { getKeyStore, notifyPhoneAiChanged, subscribePhoneAi, type ProviderId } from './key-store';
import { callProvider, getProvider, hasProvider, type ChatMessage } from './providers';

/** Which company and which model the person chose (not secret; kept plain). */
export type PhoneChoice = { provider: ProviderId; model: string };

export function phoneChoice(): PhoneChoice {
  const c = load<Partial<PhoneChoice>>(k('ai.phoneChoice'), {});
  const provider: ProviderId = hasProvider(c.provider) ? c.provider : 'anthropic';
  const p = getProvider(provider);
  const model = p.models.some((m) => m.id === c.model) ? (c.model as string) : p.defaultModel;
  return { provider, model };
}

export function savePhoneChoice(c: PhoneChoice) {
  save(k('ai.phoneChoice'), c);
  notifyPhoneAiChanged();
}

/** The chosen company's AI name while it has a saved key (the row in the AI tab), otherwise null. */
export function usePhoneAiName(): string | null {
  return useSyncExternalStore(
    subscribePhoneAi,
    () => (getKeyStore().get(phoneChoice().provider) ? PHONE_AI_NAME[phoneChoice().provider] : null),
    () => null,
  );
}

/** True while the chosen company has a saved key. Screens that show it update when a key or the choice changes. */
export function usePhoneKeySaved(): boolean {
  return useSyncExternalStore(
    subscribePhoneAi,
    () => !!getKeyStore().get(phoneChoice().provider),
    () => false,
  );
}

/** Switching company puts the model back to that company's default. The keys of the others stay. */
export function chooseProvider(provider: ProviderId): PhoneChoice {
  const next = { provider, model: getProvider(provider).defaultModel };
  savePhoneChoice(next);
  return next;
}

export type AskArgs = {
  /** Who this is for: a friend's key, or 'self' for the owner's own chat. */
  peer: string;
  system: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

/**
 * Sends the messages to the AI and returns its answer. Throws PhoneAiRefused before anything
 * leaves the device (stopped, no key, no permission for the company, daily limit, a secret in the text), or after the answer
 * came back (a secret in the answer), and ProviderError for a failed call.
 */
export async function askPhoneAi({ peer, system, messages, signal, fetchImpl }: AskArgs): Promise<string> {
  if (phoneAiStopped()) throw new PhoneAiRefused('stopped');
  // The owner's own chat with the AI is not a friend's chat. A friend's chat is read and drafted for only
  // as far as the step of the whole account and of this chat allow (「AIに任せること」).
  if (peer !== 'self') {
    const step = effectiveLevel(getAiPermissions(), { layer: 'friend', id: peer });
    if (step === 'none') throw new PhoneAiRefused('levelNone');
    if (step === 'read') throw new PhoneAiRefused('levelRead');
  }
  const { provider, model } = phoneChoice();
  const key = getKeyStore().get(provider);
  if (!key) throw new PhoneAiRefused('noKey');
  // Every screen asks for permission first; this stops a send from one that forgot to.
  if (!phoneConsented(peer === 'self' ? 'self' : 'draft', provider)) throw new PhoneAiRefused('consent');
  if (!phoneMayAsk(peer)) throw new PhoneAiRefused('daily');
  if (findSecret(system) || messages.some((m) => findSecret(m.content))) throw new PhoneAiRefused('secret');
  recordPhoneAsk(peer);
  const answer = await callProvider(provider, { key, model, system, messages, signal, fetchImpl });
  if (findSecret(answer)) throw new PhoneAiRefused('secretReply');
  return answer;
}

// ---------- the owner's own chat with the phone's AI ----------

export type PhoneLine = { role: 'user' | 'assistant'; text: string; at: number };
export const PHONE_CHAT_MAX = 50;

export function loadPhoneChat(): PhoneLine[] {
  const l = load<PhoneLine[]>(k('ai.phoneChat'), []);
  return Array.isArray(l) ? l.slice(-PHONE_CHAT_MAX) : [];
}

export function savePhoneChat(lines: PhoneLine[]) {
  save(k('ai.phoneChat'), lines.slice(-PHONE_CHAT_MAX));
  notifyPhoneAiChanged();
}

export function clearPhoneChat() {
  save(k('ai.phoneChat'), []);
  notifyPhoneAiChanged();
}

// ---------- the phone's AI as a row in the chat list and the friend list ----------

/** The name the person knows the chosen company's AI by. */
export const PHONE_AI_NAME: Record<ProviderId, string> = { anthropic: 'Claude', openai: 'ChatGPT', google: 'Gemini' };

/** The words under the name that say this AI runs on the person's own API key. */
export const PHONE_AI_TAG = 'APIキー';

/**
 * The phone's AI as the lists show it: null until the chosen company has a key, otherwise its name and
 * the last line of the owner's chat with it. Updates when a key, the choice or the chat changes.
 */
export function usePhoneAiRow(): { name: string; last?: PhoneLine } | null {
  const hasKey = usePhoneKeySaved();
  const version = useSyncExternalStore(
    subscribePhoneAi,
    () => JSON.stringify([phoneChoice().provider, loadPhoneChat().slice(-1)]),
    () => '',
  );
  if (!hasKey) return null;
  void version;
  const last = loadPhoneChat().slice(-1)[0];
  // A reply saved before the Markdown was taken out shows plain in the list too.
  return { name: PHONE_AI_NAME[phoneChoice().provider], last: last && last.role === 'assistant' ? { ...last, text: plainReply(last.text) } : last };
}
