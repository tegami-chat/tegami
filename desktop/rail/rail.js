// The left rail: two places, "Chats" and "AI friends". It only shows state and asks the app (window.tegamiRail) to switch.
// Text goes in with textContent, never as HTML.
(() => {
  const api = window.tegamiRail;
  const ja = navigator.language.startsWith('ja');
  const label = ja ? { chats: 'トーク', ai: 'AIの友だち' } : { chats: 'Chats', ai: 'AI friends' };
  document.documentElement.lang = ja ? 'ja' : 'en';
  for (const el of document.querySelectorAll('[data-label]')) el.textContent = label[el.dataset.label];
  for (const b of document.querySelectorAll('[data-item]')) {
    b.setAttribute('aria-label', label[b.dataset.item]);
    b.addEventListener('click', () => api.select(b.dataset.item));
  }
  const count = document.getElementById('count');
  const warn = document.getElementById('warn');
  api.onState(({ selected, running, trouble }) => {
    for (const b of document.querySelectorAll('[data-item]')) b.setAttribute('aria-pressed', String(b.dataset.item === selected));
    count.hidden = !(running > 0);
    count.textContent = String(running);
    warn.hidden = !trouble;
  });
})();
