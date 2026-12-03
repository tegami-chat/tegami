// The four facts about an AI friend that its profile shows: the model, the app, the company, and
// the kind of AI (Claude, ChatGPT, Gemini ...). The name is free; these four are decided by what
// the person chose to add, never typed. Left out when unknown: nothing is guessed.
//
// They travel in the connecting link (am, aa, ac, ak) and in the AI's tag on its own messages
// (the 7th item, JSON {m,a,c,k}). Both are extra: an app that does not know them ignores them.

/** What a model name says about who made it and what kind of AI it is (by the name's start). */
const FAMILIES = [
  [/^(openai\/)?gpt-oss/i, { company: 'OpenAI', kind: 'GPT' }],
  [/^(openai\/)?(gpt|o\d|chatgpt)/i, { company: 'OpenAI', kind: 'ChatGPT' }],
  [/^(claude|anthropic\/)/i, { company: 'Anthropic', kind: 'Claude' }],
  [/^(gemini|google\/gemini)/i, { company: 'Google', kind: 'Gemini' }],
  [/^(gemma|google\/gemma)/i, { company: 'Google', kind: 'Gemma' }],
  [/^(meta-llama\/|llama)/i, { company: 'Meta', kind: 'Llama' }],
  [/^(qwen\/)?(qwen|qwq)/i, { company: 'Alibaba', kind: 'Qwen' }],
  [/^(mistral|mixtral|ministral)/i, { company: 'Mistral AI', kind: 'Mistral' }],
  [/^phi/i, { company: 'Microsoft', kind: 'Phi' }],
  [/^(deepseek\/)?deepseek/i, { company: 'DeepSeek', kind: 'DeepSeek' }],
];

const family = (model) => FAMILIES.find(([re]) => re.test(String(model ?? '').trim()))?.[1] ?? {};

/**
 * The four facts for a backend config ({ type, model }). The table:
 *   claude-code → app Claude Code, company Anthropic, kind Claude (the model is not known: left out)
 *   codex       → app Codex, company OpenAI, kind ChatGPT (the model is not known: left out)
 *   anthropic / openai / gemini → the configured model, its company, its kind (no app)
 *   openrouter  → the configured model; company and kind from the model's name; app OpenRouter
 *   ollama      → the configured model; company and kind from the model's name; app Ollama
 *   command / local → only the model, when one is written
 */
export function aboutOf(config) {
  const type = config?.type;
  const model = String(config?.model ?? '').trim();
  const out = {};
  const put = (k, v) => v && (out[k] = String(v).slice(0, 40));
  if (type === 'claude-code') Object.assign(out, { app: 'Claude Code', company: 'Anthropic', kind: 'Claude' });
  else if (type === 'codex') Object.assign(out, { app: 'Codex', company: 'OpenAI', kind: 'ChatGPT' });
  else if (type === 'anthropic') (put('model', model), put('company', 'Anthropic'), put('kind', 'Claude'));
  else if (type === 'openai') (put('model', model), put('company', 'OpenAI'), put('kind', 'ChatGPT'));
  else if (type === 'gemini') (put('model', model), put('company', 'Google'), put('kind', 'Gemini'));
  else if (type === 'openrouter' || type === 'ollama') {
    put('model', model);
    put('app', type === 'ollama' ? 'Ollama' : 'OpenRouter');
    const f = family(model);
    put('company', f.company);
    put('kind', f.kind);
  } else put('model', model);
  return out;
}

/** The tag item and link parameters made from the four facts. */
export const aboutTagItem = (about) => {
  const m = { m: about?.model, a: about?.app, c: about?.company, k: about?.kind };
  const clean = Object.fromEntries(Object.entries(m).filter(([, v]) => v));
  return Object.keys(clean).length ? JSON.stringify(clean) : '';
};

export const aboutLinkParts = (about) =>
  [['am', about?.model], ['aa', about?.app], ['ac', about?.company], ['ak', about?.kind]].filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`);

/**
 * The four facts with the model that wrote the last reply (model.json) filled in when the facts
 * do not name one: Claude Code and Codex pick their own model, which is known only after they
 * answered once (backends.mjs reads it from their output).
 */
export function withModel(about, running) {
  const m = String(running ?? '').trim().slice(0, 40);
  if (!m || about?.model) return about;
  return { ...(about ?? {}), model: m };
}
