// The AI friends screen. It only shows things and asks the app (window.tegamiAi) to act.
// Text goes in with textContent, never as HTML.
(() => {
  const api = window.tegamiAi;
  const ja = navigator.language.startsWith('ja');
  const S = ja
    ? {
        title: 'AIの友だち',
        add: 'AIを足す',
        none: 'まだAIの友だちはいません。',
        running: '動いている',
        waiting: '起動し直すところ',
        trouble: '起動に失敗し続けている',
        stopped: '止まっている',
        other: '別の場所で動いている',
        out: 'ログインが切れた',
        stop: '止める',
        start: '動かす',
        auto: 'パソコンを起動したら動かす',
        connect: 'Tegamiでつなぐ',
        tryOnce: '返事を試す',
        remove: '外す',
        name: '名前',
        make: '友だちにする',
        rescan: 'もう一度探す',
        login: 'ログインする',
        install: '入れ方を開く',
        notFound: '見つかりません',
        noModels: 'モデルがありません',
        model: 'モデル名',
        key: 'APIキー',
        command: 'コマンドを1行で書く',
        lastArg: '手紙を最後の引数で渡す（標準入力のかわり）',
        other_: 'その他（コマンドを書く）',
        made: '友だちにしました。「Tegamiでつなぐ」を押してください。',
        asking: '尋ねています…',
        loggedOut: 'ログインが切れています',
      }
    : {
        title: 'AI friends',
        add: 'Add an AI',
        none: 'No AI friends yet.',
        running: 'Running',
        waiting: 'Starting again',
        trouble: 'Keeps failing to start',
        stopped: 'Stopped',
        other: 'Running somewhere else',
        out: 'Signed out',
        stop: 'Stop',
        start: 'Start',
        auto: 'Start when this computer starts',
        connect: 'Connect in Tegami',
        tryOnce: 'Try a reply',
        remove: 'Remove',
        name: 'Name',
        make: 'Make a friend',
        rescan: 'Look again',
        login: 'Sign in',
        install: 'How to install',
        notFound: 'Not found',
        noModels: 'No models',
        model: 'Model name',
        key: 'API key',
        command: 'Command line',
        lastArg: 'Pass the letter as the last argument (instead of stdin)',
        other_: 'Other (write a command)',
        made: 'Made. Press "Connect in Tegami".',
        asking: 'Asking…',
        loggedOut: 'Signed out',
      };
  const KEYED = [
    ['anthropic', 'Anthropic API'],
    ['openai', 'OpenAI API'],
    ['gemini', 'Google Gemini API'],
    ['openrouter', 'OpenRouter'],
  ];

  const $ = (id) => document.getElementById(id);
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k) n.append(k);
    return n;
  }
  const text = (s) => document.createTextNode(s);

  document.title = S.title;
  $('title').textContent = S.title;
  $('addTitle').textContent = S.add;

  // ---------- the AI friends made ----------

  const notes = new Map(); // id -> { text, error }
  let busy = false;

  async function act(fn) {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
      await refresh();
    }
  }

  function friendCard(f) {
    const note = notes.get(f.id);
    const running = f.status === 'running' || f.status === 'waiting' || f.status === 'trouble';
    const label = f.login === 'out' && running ? S.out : S[f.status];
    return el(
      'div',
      { class: 'card', 'data-id': f.id },
      el(
        'div',
        { class: 'row' },
        el('div', { class: 'grow' }, el('span', { class: 'name', text: f.name }), text('  '), el('span', { class: 'muted', text: f.model || f.backend })),
        el('span', { class: `status ${f.login === 'out' && running ? 'out' : f.status}`, text: label, 'data-status': f.status }),
      ),
      el(
        'div',
        { class: 'row' },
        running
          ? el('button', { text: S.stop, 'data-act': 'stop', onclick: () => act(async () => void (await api.stop({ id: f.id }))) })
          : el('button', { text: S.start, 'data-act': 'start', onclick: () => act(async () => void (await api.start({ id: f.id }))) }),
        el('button', { text: S.connect, 'data-act': 'connect', onclick: () => act(async () => void (await api.connect({ id: f.id }))) }),
        el('button', {
          text: S.tryOnce,
          'data-act': 'try',
          onclick: () =>
            act(async () => {
              notes.set(f.id, { text: S.asking });
              render();
              const r = await api.tryOnce({ id: f.id });
              notes.set(f.id, r.ok ? { text: r.text } : { text: r.error, error: true });
            }),
        }),
        el('span', { class: 'grow' }),
        el('button', {
          class: 'danger',
          text: S.remove,
          'data-act': 'remove',
          onclick: () =>
            act(async () => {
              const r = await api.remove({ id: f.id });
              if (r.ok && r.removed) notes.delete(f.id);
            }),
        }),
      ),
      el(
        'label',
        { class: 'row' },
        el('input', { type: 'checkbox', checked: f.autostart, 'data-act': 'auto', onchange: (e) => act(async () => void (await api.autostart({ id: f.id, on: e.target.checked }))) }),
        text(S.auto),
      ),
      note && el('div', { class: `note${note.error ? ' error' : ''}`, 'data-note': '', text: note.text }),
    );
  }

  let friends = [];
  function render() {
    const box = $('friends');
    box.replaceChildren(...(friends.length ? friends.map(friendCard) : [el('div', { class: 'empty', text: S.none })]));
  }

  async function refresh() {
    const r = await api.friends();
    if (r.ok) {
      friends = r.list;
      render();
    }
  }

  // ---------- adding one ----------

  let choice = null;
  const form = { name: '', model: {}, key: {}, run: '', arg: false };

  function pickRow(id, title, extra, disabled) {
    return el(
      'div',
      {},
      el(
        'label',
        { class: 'pick' },
        el('input', {
          type: 'radio',
          name: 'ai',
          value: id,
          disabled,
          checked: choice === id,
          onchange: () => {
            choice = id;
            if (!form.name || form.suggested) {
              form.name = title.split('（')[0].split(' (')[0];
              form.suggested = true;
              $('nameInput').value = form.name;
            }
          },
        }),
        el('span', {}, text(title)),
      ),
      extra && el('div', { class: 'fields' }, extra),
    );
  }

  async function renderAdd(list) {
    const box = $('add');
    const rows = [];
    const find = (id) => list.find((a) => a.id === id);
    if (!choice) choice = ['claude-code', 'codex', 'ollama'].find((id) => find(id)?.found && find(id)?.loggedIn !== false) ?? null;

    for (const id of ['claude-code', 'codex']) {
      const a = find(id);
      if (a.found && a.loggedIn !== false) rows.push(pickRow(id, a.name, null, false));
      else if (a.found) {
        rows.push(
          el('div', { class: 'row' }, el('span', { class: 'grow', text: `${a.name}：${S.loggedOut}` }), el('button', { text: S.login, 'data-act': `login-${id}`, onclick: async () => (await api.login({ kind: id }), setTimeout(scan, 4000)) }))
        );
      } else {
        rows.push(
          el('div', { class: 'row' }, el('span', { class: 'grow', text: `${a.name}：${S.notFound}` }), el('button', { text: S.install, 'data-act': `install-${id}`, onclick: () => api.install({ kind: id }) }))
        );
      }
    }
    const ollama = find('ollama');
    if (ollama.found) {
      const select = el('select', { id: 'ollamaModel', onchange: (e) => (form.model.ollama = e.target.value) });
      for (const m of ollama.models) select.append(el('option', { value: m, text: m }));
      if (!ollama.models.length) select.append(el('option', { value: '', text: S.noModels }));
      form.model.ollama = ollama.models[0] ?? '';
      rows.push(pickRow('ollama', 'Ollama', select, false));
    }
    for (const [id, title] of KEYED) {
      rows.push(
        pickRow(
          id,
          title,
          [
            el('input', { type: 'text', placeholder: S.model, 'data-field': `model-${id}`, oninput: (e) => (form.model[id] = e.target.value) }),
            el('input', { type: 'password', placeholder: S.key, autocomplete: 'off', 'data-field': `key-${id}`, oninput: (e) => (form.key[id] = e.target.value) }),
          ],
          false,
        ),
      );
    }
    rows.push(
      pickRow(
        'command',
        S.other_,
        [
          el('input', { type: 'text', placeholder: S.command, 'data-field': 'run', oninput: (e) => (form.run = e.target.value) }),
          el('label', { class: 'row' }, el('input', { type: 'checkbox', 'data-field': 'arg', onchange: (e) => (form.arg = e.target.checked) }), text(S.lastArg)),
        ],
        false,
      ),
    );

    const result = el('div', { class: 'note', id: 'addNote' });
    const make = el('button', {
      class: 'primary',
      id: 'make',
      text: S.make,
      onclick: async () => {
        if (busy || !choice) return;
        busy = true;
        make.disabled = true;
        try {
          const backend = { type: choice };
          if (choice === 'ollama') backend.model = form.model.ollama;
          else if (choice === 'command') Object.assign(backend, { run: form.run, promptArg: form.arg });
          else if (KEYED.some(([id]) => id === choice)) backend.model = form.model[choice];
          const r = await api.create({ name: $('nameInput').value, backend, apiKey: KEYED.some(([id]) => id === choice) ? form.key[choice] : undefined });
          result.textContent = r.ok ? S.made : r.error;
          result.className = `note${r.ok ? '' : ' error'}`;
          if (r.ok) {
            for (const k of Object.keys(form.key)) form.key[k] = '';
            document.querySelectorAll('input[type=password]').forEach((i) => (i.value = ''));
          }
        } finally {
          busy = false;
          make.disabled = false;
          await refresh();
        }
      },
    });
    box.replaceChildren(
      el('div', { class: 'card' }, ...rows),
      el('div', { class: 'row' }, el('input', { type: 'text', id: 'nameInput', placeholder: S.name, value: form.name, oninput: (e) => ((form.name = e.target.value), (form.suggested = false)) })),
      el('div', { class: 'row' }, make, el('button', { text: S.rescan, id: 'rescan', onclick: scan })),
      result,
    );
    if (choice && !form.name) {
      form.name = (find(choice)?.name ?? '').trim();
      form.suggested = true;
      $('nameInput').value = form.name;
    }
  }

  async function scan() {
    const r = await api.discover();
    if (r.ok) await renderAdd(r.list);
  }

  refresh();
  scan();
  setInterval(refresh, 2000);
})();
