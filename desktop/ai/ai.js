// The AI friends screen. It only shows things and asks the app (window.tegamiAi) to act.
// Text goes in with textContent, never as HTML.
(() => {
  const api = window.tegamiAi;
  const ja = navigator.language.startsWith('ja');
  const S = ja
    ? {
        title: '友だちAI',
        back: 'トークに戻る',
        add: '友だちAIを追加',
        none: 'まだ友だちAIはいません。',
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
        kindL: 'AIの種類',
        modelL: 'モデル',
        modelLater: '1回やり取りすると表示されます',
        appL: 'アプリ',
        companyL: '会社',
        asOwner: (n) => `${n}としてつなぎます`,
        connected: (n) => `${n}とつながっています`,
        profile: 'プロフィール',
        changePicture: 'アイコンを変更',
        defaultPicture: '元のアイコンに戻す',
        phone: 'スマホでつなぐ',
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
        detail: '指示と設定',
        fixed: '書き換えられない決まり',
        mine: 'このAIへの指示',
        save: '保存',
        reset: '既定に戻す',
        allowed: '許していること',
        denied: '許していないこと',
        fine: '細かい設定',
        remember: '会話を覚える',
        keepDays: '残す日数',
        daily: '1人に1日に返す通数',
        saved: '保存しました',
        qr: 'スマホで読み取る',
        qrNote: '10分間、1回だけ使えます。スマホのTegamiで「友だち追加」を開き、QRコードスキャンで読み取ってください。',
        oldTasks: (names) => `古い自動起動が残っています（Windowsのタスクスケジューラ）：${names}。このアプリがAIを動かすので、二重にならないよう外します。`,
        oldButton: '古い自動起動を外して、このアプリで動かす',
        oldFailed: (names) => `外せなかったもの：${names}`,
      }
    : {
        title: 'AI friends',
        back: 'Back to chats',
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
        kindL: 'Kind of AI',
        modelL: 'Model',
        modelLater: 'Shown after one reply',
        appL: 'App',
        companyL: 'Company',
        asOwner: (n) => `Connects as ${n}`,
        connected: (n) => `Connected with ${n}`,
        profile: 'Profile',
        changePicture: 'Change icon',
        defaultPicture: 'Use the original icon',
        phone: 'Connect a phone',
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
        detail: 'Instructions and settings',
        fixed: 'Rules that cannot be changed',
        mine: 'Instructions for this AI',
        save: 'Save',
        reset: 'Back to default',
        allowed: 'Allowed',
        denied: 'Not allowed',
        fine: 'Settings',
        remember: 'Remember conversations',
        keepDays: 'Days to keep',
        daily: 'Replies a day to one person',
        saved: 'Saved',
        qr: 'Scan with phone',
        qrNote: 'Valid for 10 minutes, one use. In Tegami on your phone, open Add friend and scan this code.',
        oldTasks: (names) => `Old automatic startups are still set up (Windows Task Scheduler): ${names}. This app runs the AI now, so they are removed to avoid running it twice.`,
        oldButton: 'Remove the old startup and run it in this app',
        oldFailed: (names) => `Could not remove: ${names}`,
      };
  const KEYED = [
    ['anthropic', 'Anthropic API'],
    ['openai', 'OpenAI API'],
    ['gemini', 'Google Gemini API'],
    ['openrouter', 'OpenRouter'],
  ];

  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  // A small robot head for an AI (drawn here: nothing is loaded from outside).
  function robot() {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    const d = document.createElementNS(SVG, 'path');
    d.setAttribute('d', 'M20 9V7a2 2 0 0 0-2-2h-3V3a3 3 0 0 0-6 0v2H6a2 2 0 0 0-2 2v2a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2zm-5.5 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm-5 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zM12 5a1 1 0 1 1 0-2 1 1 0 0 1 0 2z');
    svg.append(d);
    return svg;
  }
  // No official logos (Claude, OpenAI, Gemini ...): each company's trademark rules ask for its permission
  // before an app shows its logo (checked 2026-12-03; anthropic.com/legal/trademark-guidelines,
  // openai.com/brand and the others in desktop/README.md). The robot is the default; the owner may choose a picture.
  // The owner's own pictures: id -> { at, src } (asked once per change of avatar.png).
  const pictures = new Map();
  function avatar(f, big) {
    const box = el('span', { class: `avatar${big ? ' big' : ''}`, 'data-avatar': f.picture ? 'own' : 'robot' });
    if (f.picture) {
      const p = pictures.get(f.id);
      if (p?.at === f.picture && p.src) box.append(el('img', { src: p.src, alt: '' }));
      else {
        box.append(robot());
        if (p?.at !== f.picture) {
          pictures.set(f.id, { at: f.picture, src: '' });
          api.picture({ id: f.id }).then((r) => {
            if (r.ok && r.src) {
              pictures.set(f.id, { at: f.picture, src: r.src });
              drawn = '';
              refresh();
            }
          });
        }
      }
    } else box.append(robot());
    return box;
  }
  function plus() {
    const n = document.createElement('span');
    n.textContent = '＋';
    return n;
  }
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
  $('addBtn').replaceChildren(plus(), text(S.add));
  $('backBtn').textContent = S.back;
  $('backBtn').addEventListener('click', () => api.back());
  // With the account rail beside this screen, the rail is the way back.
  api.onRail?.((beside) => { $('backBtn').hidden = beside; });

  // ---------- the AI friends made ----------

  const notes = new Map(); // id -> { text, error }
  const qrs = new Map(); // id -> { src, at } (the QR code of the connecting link, valid 10 minutes)
  const QR_MS = 10 * 60_000;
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

  /**
   * One action on an AI friend. A failure shows under that friend; once one works, an older failure goes.
   * done(r) runs after a success.
   */
  function attempt(id, call, done) {
    return act(async () => {
      const r = await call();
      if (!r.ok) {
        notes.set(id, { text: r.error || 'Error', error: true });
        drawn = ''; // the same failure twice still redraws, so a ticked box goes back
      } else {
        if (notes.get(id)?.error) notes.delete(id);
        done?.(r);
      }
    });
  }

  // ---------- instructions and settings of one AI friend ----------

  // The panel of an AI friend is built once and kept (the screen is drawn again now and then), so
  // what is being typed stays where it is.
  const panels = new Map(); // id -> element
  let sel = null; // the AI friend shown on the right; null = the one to add
  let adding = false;

  function buildPanel(id) {
    const box = el('div', { class: 'detail', 'data-detail': id });
    const sayBox = el('div', { class: 'note', 'data-say': '' });
    const say = (t, error) => {
      sayBox.textContent = t;
      sayBox.className = `note${error ? ' error' : ''}`;
    };
    const list = (title, items, key) => [el('h3', { text: title }), el('ul', { 'data-list': key }, ...items.map((t) => el('li', { text: t })))];
    const draw = (d) => {
      const area = el('textarea', { rows: '8', 'data-field': 'instructions', spellcheck: 'false' });
      area.value = d.instructions;
      const remember = el('input', { type: 'checkbox', 'data-field': 'remember' });
      remember.checked = d.settings.remember;
      const num = (field, value, [lo, hi]) => {
        const i = el('input', { type: 'number', min: String(lo), max: String(hi), step: '1', 'data-field': field });
        i.value = String(value);
        return i;
      };
      const keepDays = num('keepDays', d.settings.keepDays, d.ranges.keepDays);
      const daily = num('dailyReplies', d.settings.dailyReplies, d.ranges.dailyReplies);
      const take = (r) => (r.ok ? (draw(r.detail), say(S.saved)) : say(r.error, true));
      box.replaceChildren(
        el('h3', { text: S.fixed }),
        el('div', { class: 'rules', 'data-rules': '', text: d.safety.join('\n') }),
        el('h3', { text: S.mine }),
        area,
        el(
          'div',
          { class: 'row' },
          el('button', { class: 'primary', text: S.save, 'data-act': 'save-instructions', onclick: async () => take(await api.instructions({ id, text: area.value })) }),
          el('button', { text: S.reset, 'data-act': 'reset-instructions', onclick: async () => take(await api.instructions({ id, reset: true })) }),
        ),
        ...list(S.allowed, d.allowed, 'allowed'),
        ...list(S.denied, d.denied, 'denied'),
        el('h3', { text: S.fine }),
        el('label', { class: 'row' }, remember, text(S.remember)),
        el('label', { class: 'row' }, keepDays, text(S.keepDays)),
        el('label', { class: 'row' }, daily, text(S.daily)),
        el(
          'div',
          { class: 'row' },
          el('button', {
            class: 'primary',
            text: S.save,
            'data-act': 'save-settings',
            onclick: async () => take(await api.settings({ id, remember: remember.checked, keepDays: Number(keepDays.value), dailyReplies: Number(daily.value) })),
          }),
        ),
        sayBox,
      );
    };
    api.detail({ id }).then((r) => (r.ok ? draw(r.detail) : say(r.error, true)));
    return box;
  }

  const stateOf = (f) => {
    const running = f.status === 'running' || f.status === 'waiting' || f.status === 'trouble';
    const out = f.login === 'out' && running;
    return { running, cls: out ? 'out' : f.status, label: out ? S.out : S[f.status] };
  };

  function choose(id) {
    sel = id;
    adding = false;
    drawn = '';
    refresh();
  }

  function item(f) {
    const st = stateOf(f);
    return el(
      'button',
      { class: `item${sel === f.id && !adding ? ' on' : ''}`, 'data-id': f.id, onclick: () => choose(f.id) },
      avatar(f, false),
      el('span', { class: 'who' }, el('span', { class: 'name', text: f.name }), el('span', { class: 'sub', text: st.label })),
      el('span', { class: `dot ${st.cls}`, 'data-dot': f.status }),
    );
  }

  /** Claude Code and Codex choose their own model: it is known only after they answered once (model.json). */
  const MODEL_LATER = new Set(['claude-code', 'codex']);

  /** The four facts, in the order of the Tegami app's profile (the kind, the model, the app, the company). */
  function facts(f) {
    const about = f.about;
    const later = !about?.model && MODEL_LATER.has(f.backend);
    const rows = [
      [S.kindL, about?.kind],
      [S.modelL, about?.model || (later ? S.modelLater : '')],
      [S.appL, about?.app],
      [S.companyL, about?.company],
    ].filter(([, v]) => v);
    if (!rows.length) return [];
    return [
      el(
        'div',
        { class: 'facts', 'data-facts': '' },
        ...rows.map(([k, v]) => el('div', { class: 'fact' }, el('span', { class: 'k', text: k }), el('span', { class: `v${v === S.modelLater && later ? ' later' : ''}`, text: v, ...(v === S.modelLater && later ? { 'data-model-later': '' } : {}) }))),
      ),
    ];
  }

  let accountName = '';
  let accountKey = '';

  // Like act, but never dropped while another action runs (a press of 保存 during a restart still counts).
  async function now(fn) {
    try {
      await fn();
    } finally {
      drawn = '';
      await refresh();
    }
  }

  // The name and icon of one AI friend, built once and kept like the panel (what is being typed stays).
  const profiles = new Map(); // id -> { box, input, reset }
  function profileOf(f) {
    let p = profiles.get(f.id);
    if (!p) {
      const sayBox = el('div', { class: 'note' });
      const say = (t, error) => {
        sayBox.textContent = t;
        sayBox.className = `note${error ? ' error' : ''}`;
      };
      const input = el('input', { type: 'text', maxlength: '40', 'data-field': 'rename', 'aria-label': S.name });
      input.value = f.name;
      const save = el('button', {
        class: 'primary',
        text: S.save,
        'data-act': 'rename',
        onclick: () =>
          now(async () => {
            const r = await api.rename({ id: f.id, name: input.value });
            if (r.ok) {
              input.value = r.name;
              say(S.saved);
            } else say(r.error, true);
          }),
      });
      const change = el('button', {
        text: S.changePicture,
        'data-act': 'choose-picture',
        onclick: () =>
          now(async () => {
            const r = await api.choosePicture({ id: f.id });
            if (!r.ok) say(r.error, true);
            else if (r.changed) say(S.saved);
          }),
      });
      const reset = el('button', {
        text: S.defaultPicture,
        'data-act': 'reset-picture',
        onclick: () =>
          now(async () => {
            const r = await api.resetPicture({ id: f.id });
            if (r.ok) {
              pictures.delete(f.id);
              say(S.saved);
            } else say(r.error, true);
          }),
      });
      const box = el(
        'div',
        { class: 'card', 'data-profile': f.id },
        el('label', { class: 'field' }, el('span', { class: 'k', text: S.name }), el('span', { class: 'row' }, el('span', { class: 'grow' }, input), save)),
        el('div', { class: 'row' }, change, reset),
        sayBox,
      );
      p = { box, input, reset, shown: f.name };
      profiles.set(f.id, p);
    }
    // A name changed elsewhere shows here, unless it is being typed.
    if (p.shown !== f.name && document.activeElement !== p.input) p.input.value = f.name;
    p.shown = f.name;
    p.reset.hidden = !f.picture;
    return p.box;
  }

  function pane(f) {
    const note = notes.get(f.id);
    const st = stateOf(f);
    const connected = !!accountKey && f.owner === accountKey;
    if (!panels.has(f.id)) panels.set(f.id, buildPanel(f.id));
    const auto = el('label', { class: 'row' }, el('input', { type: 'checkbox', checked: f.autostart, 'data-act': 'auto', onchange: (e) => attempt(f.id, () => api.autostart({ id: f.id, on: e.target.checked })) }), text(S.auto));
    return el(
      'div',
      { class: 'card-wrap', 'data-id': f.id },
      el('div', { class: 'head' }, avatar(f, true), el('span', { class: 'name', text: f.name }), el('span', { class: `status ${st.cls}`, text: st.label, 'data-status': f.status }), ...facts(f)),
      el(
        'div',
        { class: 'actions' },
        // Already the friend of the account open in the window: only say so. Otherwise the button that connects.
        connected
          ? el('div', { class: 'connected', 'data-connected': '', text: S.connected(accountName || '') })
          : [
              accountName && el('div', { class: 'as', 'data-as': '', text: S.asOwner(accountName) }),
              el('button', { class: 'primary', text: S.connect, 'data-act': 'connect', onclick: () => attempt(f.id, () => api.connect({ id: f.id })) }),
            ],
        el(
          'div',
          { class: 'pair' },
          st.running
            ? el('button', { text: S.stop, 'data-act': 'stop', onclick: () => attempt(f.id, () => api.stop({ id: f.id })) })
            : el('button', { text: S.start, 'data-act': 'start', onclick: () => attempt(f.id, () => api.start({ id: f.id })) }),
          f.login === 'out' && (f.backend === 'claude-code' || f.backend === 'codex') && el('button', { text: S.login, 'data-act': 'login', onclick: () => attempt(f.id, () => api.login({ kind: f.backend })) }),
        ),
        el(
          'div',
          { class: 'pair' },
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
          el('button', {
            text: S.qr,
            'data-act': 'qr',
            onclick: () =>
              act(async () => {
                const r = await api.qr({ id: f.id });
                if (r.ok) {
                  qrs.set(f.id, { src: r.src, at: Date.now() });
                  notes.delete(f.id);
                } else notes.set(f.id, { text: r.error, error: true });
              }),
          }),
        ),
      ),
      note && el('div', { class: `note${note.error ? ' error' : ''}`, 'data-note': '', text: note.text }),
      qrs.has(f.id) && el('div', { class: 'qr', 'data-qr': '' }, el('img', { src: qrs.get(f.id).src, alt: 'QR', width: '220', height: '220' }), el('div', { class: 'note', text: S.qrNote })),
      el('h3', { text: S.profile }),
      profileOf(f),
      el('h3', { text: S.detail }),
      el('div', { class: 'card' }, auto, panels.get(f.id)),
      el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', {
        class: 'danger',
        text: S.remove,
        'data-act': 'remove',
        onclick: () =>
          attempt(f.id, () => api.remove({ id: f.id }), (r) => {
            if (!r.removed) return;
            notes.delete(f.id);
            sel = null;
          }),
      })),
    );
  }

  // The old Task Scheduler registrations: one line naming them, and the button that removes them (nothing is removed without it).
  let oldIds = [];
  let oldFailed = [];
  function renderNotice() {
    $('notice').replaceChildren(
      ...(oldIds.length
        ? [
            el(
              'div',
              { class: 'card', 'data-old-tasks': oldIds.join(',') },
              el('div', { class: 'note', text: S.oldTasks(oldIds.join(ja ? '、' : ', ')) }),
              el('div', { class: 'row' }, el('button', { class: 'primary', text: S.oldButton, 'data-act': 'remove-old-tasks', onclick: removeOld })),
              oldFailed.length && el('div', { class: 'note error', text: S.oldFailed(oldFailed.join(ja ? '、' : ', ')) }),
            ),
          ]
        : []),
    );
  }
  function removeOld() {
    return act(async () => {
      const r = await api.removeOldTasks();
      oldFailed = r.ok ? r.failed : [];
      oldIds = [];
    });
  }

  let friends = [];
  function render() {
    for (const id of [...panels.keys()]) if (!friends.some((f) => f.id === id)) panels.delete(id);
    for (const id of [...profiles.keys()]) if (!friends.some((f) => f.id === id)) profiles.delete(id);
    if (!friends.some((f) => f.id === sel)) sel = null;
    // With nothing chosen, the first AI is shown; with none at all, the screen to add one.
    if (!adding && !sel && friends.length) sel = friends[0].id;
    const showAdd = adding || !friends.length;
    $('friends').replaceChildren(...(friends.length ? friends.map(item) : [el('div', { class: 'empty', text: S.none })]));
    $('addBtn').className = `addbtn${showAdd ? ' on' : ''}`;
    $('add').hidden = !showAdd;
    $('detail').hidden = showAdd;
    const f = friends.find((x) => x.id === sel);
    $('detail').replaceChildren(...(!showAdd && f ? [pane(f)] : []));
  }

  let drawn = '';
  async function refresh() {
    const r = await api.friends();
    if (!r.ok) return;
    friends = r.list;
    for (const [id, q] of qrs) if (Date.now() - q.at > QR_MS) qrs.delete(id);
    const old = await api.oldTasks();
    if (old.ok) oldIds = old.ids;
    // Not drawn again when nothing shown has changed (the heartbeat time changes every minute).
    const acc = await api.account();
    if (acc.ok) {
      accountName = acc.name || '';
      accountKey = acc.pubkey || '';
    }
    const sign = JSON.stringify([r.list.map(({ alive, ...rest }) => rest), [...notes.entries()], sel, adding, [...qrs.keys()], oldIds, oldFailed, accountName, accountKey]);
    if (sign === drawn) return;
    drawn = sign;
    renderNotice();
    render();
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
            sel = r.id;
            notes.set(r.id, { text: S.made });
            adding = false;
            drawn = '';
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

  const openAdd = () => {
    adding = true;
    drawn = '';
    refresh();
  };
  $('addBtn').addEventListener('click', openAdd);
  api.onShow?.((which) => which === 'add' && openAdd());
  refresh();
  scan();
  setInterval(refresh, 2000);
})();
