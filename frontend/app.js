// ── Token storage ──────────────────────────────────────────────────────────
const TOKEN_KEY = 'vocab_token';

function getToken()          { return localStorage.getItem(TOKEN_KEY); }
function setToken(t)         { localStorage.setItem(TOKEN_KEY, t); }
function clearToken()        { localStorage.removeItem(TOKEN_KEY); }

// ── API ────────────────────────────────────────────────────────────────────
const API = (window.__API_URL__ || '/api').replace(/\/$/, '');
// Registration is closed unless config.js opts in (the backend enforces it too)
const ALLOW_REGISTRATION = window.__ALLOW_REGISTRATION__ === true;

async function apiFetch(method, path, body) {
  const opts = { method, headers: {} };
  const token = getToken();
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${API}${path}`, opts);
  if (res.status === 401) {
    clearToken();
    replaceRoute('auth', { authMode: 'login' });
    throw new Error('Session expired — please log in again.');
  }
  if (res.status === 204) return null;
  const json = await res.json().catch(() => ({ detail: res.statusText }));
  if (!res.ok) throw Object.assign(new Error(json.detail || 'Request failed'), { status: res.status });
  return json;
}

const api = {
  // Auth
  register:   (email, pw) => apiFetch('POST', '/auth/register', { email, password: pw }),
  login:      (email, pw) => apiFetch('POST', '/auth/login',    { email, password: pw }),
  me:         ()           => apiFetch('GET',  '/auth/me'),
  // Cards
  stats:      ()            => apiFetch('GET',    '/cards/stats'),
  due:        ()            => apiFetch('GET',    '/cards/due'),
  list:       (cat)         => apiFetch('GET',    `/cards${cat ? `?category=${cat}` : ''}`),
  get:        (id)          => apiFetch('GET',    `/cards/${id}`),
  create:     (word)        => apiFetch('POST',   '/cards', { word }),
  update:     (id, patch)   => apiFetch('PATCH',  `/cards/${id}`, patch),
  regen:      (id, field)   => apiFetch('POST',   `/cards/${id}/regenerate`, { field: field ?? null }),
  review:     (id, rating)  => apiFetch('POST',   `/cards/${id}/review`, { rating }),
  del:        (id)          => apiFetch('DELETE',  `/cards/${id}`),
};

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  view: 'auth',
  // auth
  authMode: 'login',   // 'login' | 'register'
  // home
  stats: null,
  // study
  dueCards: [],
  studyIndex: 0,
  revealStep: 0,   // 0=word 1=examples 2=explanation 3=translation
  sessionRated: 0,
  sessionTotal: 0, // fixed once when the session's due cards are first fetched
  // cards list
  listCategory: null,
  listCards: [],
  cardSearch: '',
  // card detail
  detailCard: null,
  detailEdits: {},
  editingFields: {},   // { [field]: true } — fields switched to inline edit mode for this visit
  detailMenuOpen: false,
  settingsOpen: false,
  // home: recently-added cards, optimistic in-flight/failed adds prepended
  recentCards: [],
  pendingAdds: [], // { localId, word, status: 'pending'|'error', error? }
};

let pendingAddSeq = 0;

// ── Navigation ─────────────────────────────────────────────────────────────
// Real history entries back the SPA's navigation stack. Tab-bar destinations
// (home/study/cards) use replaceState — switching tabs never grows the stack.
// Anything "pushed" on top of a tab (currently just the detail screen) uses
// pushState, so the platform back gesture / button returns to whichever tab
// screen it was opened from, and never closes the installed PWA by surprise.

function pushRoute(view, payload = {}) {
  Object.assign(state, { view, ...payload });
  history.pushState({ view, payload }, '', `#${view}`);
  refresh();
}

function replaceRoute(view, payload = {}) {
  Object.assign(state, { view, ...payload });
  history.replaceState({ view, payload }, '', `#${view}`);
  refresh();
}

function goTab(view) {
  const payload = view === 'cards' ? { listCategory: null } : {};
  replaceRoute(view, payload);
}

function openDetail(card) {
  pushRoute('detail', {
    detailCard: card,
    detailEdits: {},
    editingFields: {},
    detailMenuOpen: false,
  });
}

window.addEventListener('popstate', (e) => {
  if (!e.state) return; // fell off the bottom of our stack — let the platform handle it
  Object.assign(state, { view: e.state.view, ...e.state.payload });
  refresh();
});

async function refresh() {
  try {
    switch (state.view) {
      case 'auth':   break;
      case 'home':   await loadHome();   break;
      case 'study':  await loadStudy();  break;
      case 'cards':  await loadCards();  break;
      case 'detail': break;
    }
  } catch (e) {
    if (state.view !== 'auth') showToast(e.message, 'error');
  }
  render();
}

// ── Data loaders ───────────────────────────────────────────────────────────
async function loadHome() {
  const [stats, allCards] = await Promise.all([api.stats(), api.list()]);
  state.stats = stats;
  state.recentCards = allCards.slice(0, 8); // list() is already created_at desc
}
async function loadStudy() {
  if (state.dueCards.length === 0) {
    flushPendingDelete();
    state.dueCards = await api.due();
    state.studyIndex = 0;
    state.revealStep = 0;
    state.sessionRated = 0;
    state.sessionTotal = state.dueCards.length; // fixed for the whole session, not recomputed per render
  }
}
async function loadCards() { state.listCards = await api.list(state.listCategory); }

// ── Render ─────────────────────────────────────────────────────────────────
const SVG = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const TABS = [
  { view: 'home',  icon: SVG('<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z"/>'), label: 'Home' },
  { view: 'study', icon: SVG('<rect x="6" y="3.5" width="12" height="15" rx="2.5"/><path d="M9 21h6"/><path d="M10 9.5h4M10 12.5h2.5"/>'), label: 'Study' },
  { view: 'cards', icon: SVG('<path d="M5 6h14M5 12h14M5 18h9"/>'), label: 'Cards' },
];

function render() {
  const root = document.getElementById('app');
  const showTabbar = ['home', 'study', 'cards'].includes(state.view);
  let html;
  switch (state.view) {
    case 'auth':   html = viewAuth();   break;
    case 'home':   html = viewHome();   break;
    case 'study':  html = viewStudy();  break;
    case 'cards':  html = viewCards();  break;
    case 'detail': html = viewDetail(); break;
  }
  root.innerHTML = html + (showTabbar ? renderTabbar() : '');
  hydrateCardImages(root);
}

// ── Cards from a series (Series Vocab extension) ───────────────────────────
// The screenshot replaces the first example; the line it was said in sits under it.
function fmtTimecode(ms) {
  if (ms == null) return '';
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(r).padStart(2, '0')}`;
}

function seriesSourceLabel(c) {
  const ep = c.source_season != null ? ` · S${c.source_season}E${c.source_episode ?? '?'}` : '';
  const tc = c.source_timecode_ms != null ? ` · ${fmtTimecode(c.source_timecode_ms)}` : '';
  return `${esc(c.source_title || 'Series')}${ep}${tc}`;
}

function seriesExampleHtml(c) {
  const picked = c.source_context?.picked || c.word;
  return `
    <div class="study-section examples series-source">
      <div class="study-section-label">${seriesSourceLabel(c)}</div>
      ${c.has_image ? `<img class="series-shot" data-card-img="${c.id}" alt="Frame from ${esc(c.source_title || 'the series')}">` : ''}
      <p class="series-line">${highlight(c.source_line || c.example_1, picked)}</p>
      <p>${highlight(c.example_2, c.word)}</p>
    </div>`;
}

const imageUrls = new Map();   // card id -> object URL (fetched once with the bearer token)
async function hydrateCardImages(root) {
  for (const img of root.querySelectorAll('img[data-card-img]')) {
    const id = img.dataset.cardImg;
    if (imageUrls.has(id)) { img.src = imageUrls.get(id); continue; }
    try {
      const res = await fetch(`${API}/cards/${id}/image`, { headers: { Authorization: `Bearer ${getToken()}` } });
      if (!res.ok) throw new Error(res.statusText);
      const url = URL.createObjectURL(await res.blob());
      imageUrls.set(id, url);
      if (img.isConnected) img.src = url;
    } catch {
      img.remove();
    }
  }
}

function renderTabbar() {
  return `
  <nav class="tabbar">
    ${TABS.map(t => `
      <button class="tab ${state.view === t.view ? 'active' : ''}" data-action="tab" data-view="${t.view}">
        <span class="tab-icon">${t.icon}</span>
        <span>${t.label}</span>
      </button>`).join('')}
  </nav>`;
}

// ── View: Auth (login / register) ─────────────────────────────────────────
function viewAuth() {
  const isLogin = state.authMode === 'login';
  return `
  <div class="screen auth-screen">
    <div style="padding:0 0 2rem">
      <h1 class="auth-title brand">Vocab</h1>
      <p class="auth-sub">English vocabulary · spaced repetition</p>
    </div>

    <div class="card auth-card">
      <h2>${isLogin ? 'Log in' : 'Create account'}</h2>

      <div class="field-block">
        <label class="field-label" for="auth-email">Email</label>
        <input id="auth-email" class="input" type="email" placeholder="you@example.com"
               autocomplete="email" inputmode="email" autocapitalize="none" />
      </div>
      <div class="field-block">
        <label class="field-label" for="auth-password">Password</label>
        <input id="auth-password" class="input" type="password"
               placeholder="${isLogin ? '••••••••' : 'At least 8 characters'}"
               autocomplete="${isLogin ? 'current-password' : 'new-password'}" />
      </div>

      <button class="btn btn-primary btn-block" data-action="auth-submit">
        ${isLogin ? 'Log in' : 'Register'}
      </button>
    </div>

    ${ALLOW_REGISTRATION ? `<p class="auth-switch">
      ${isLogin ? "Don't have an account?" : 'Already have an account?'}
      <button class="btn-ghost" data-action="auth-toggle">
        ${isLogin ? 'Register' : 'Log in'}
      </button>
    </p>` : ''}
  </div>`;
}

// ── View: Home ─────────────────────────────────────────────────────────────
function viewHome() {
  const s = state.stats;
  const loaded = !!s;
  const due  = loaded ? s.due_session : 0;
  const newC = loaded ? s.new      : 0;
  const lrn  = loaded ? s.learning : 0;
  const lnd  = loaded ? s.learned  : 0;
  const totalCards = newC + lrn + lnd;
  const minutes = Math.max(1, Math.round(due * 8 / 60)); // ~8 s per card

  const legend = [[lrn, 'learning', 'learning'], [lnd, 'learned', 'learned'], [newC, 'new', 'new']]
    .filter(([n]) => n > 0)
    .map(([n, label, cls]) => `<span><i class="dot dot-${cls}"></i><b>${n}</b> ${label}</span>`).join('');

  const segbar = totalCards > 0 ? `
      <div class="segbar">
        <div class="segbar-seg learned"  style="flex:${lnd} 0 auto"></div>
        <div class="segbar-seg learning" style="flex:${lrn} 0 auto"></div>
        <div class="segbar-seg new"      style="flex:${newC} 0 auto"></div>
      </div>
      <div class="seglegend">${legend}</div>` : '';

  const heroTop = !loaded ? `
      <div class="hero-count hero-count--muted">…</div>` :
    due > 0 ? `
      <div class="hero-line">
        <div class="hero-count">${due}</div>
        <div class="hero-label">${due === 1 ? 'word' : 'words'} to review<br><span>about ${minutes} min</span></div>
      </div>` : `
      <div class="hero-line">
        <div class="hero-count hero-count--done">✓</div>
        <div class="hero-label">All caught up<br><span>add a word or come back tomorrow</span></div>
      </div>`;

  const settings = state.settingsOpen ? `
    <div class="sheet-backdrop" data-action="close-settings"></div>
    <div class="sheet">
      <button class="sheet-action danger" data-action="logout">Log out</button>
      <button class="sheet-action cancel" data-action="close-settings">Cancel</button>
    </div>` : '';

  return `
  <div class="screen screen--composer">
    <div class="home-head">
      <h1 class="home-title">Vocab</h1>
      <button class="btn btn-icon" data-action="open-settings" aria-label="Settings">
        ${SVG('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>')}
      </button>
    </div>

    <div class="hero">
      ${heroTop}
      ${segbar}
      <button class="btn btn-primary btn-block hero-cta" data-action="start-study" ${!due ? 'disabled' : ''}>
        ${due > 0 ? 'Start review' : 'Nothing to review'}
      </button>
    </div>

    <div class="section-head">
      <span class="section-title">Recently added</span>
      <button class="link-btn" data-action="tab" data-view="cards">All cards</button>
    </div>
    <div class="list" id="recent-list">${buildRecentListHtml()}</div>

    <div class="composer">
      <div style="flex:1">
        <input id="add-input" class="input" type="text" placeholder="Add a word or phrase…" autocomplete="off"
               autocapitalize="none" spellcheck="false" enterkeyhint="done" />
        <div class="input-hint error" id="add-hint" hidden>Enter a word first</div>
      </div>
      <button class="btn btn-primary btn-add" data-action="add-word" aria-label="Add">${SVG('<path d="M12 5v14M5 12h14"/>')}</button>
    </div>
    ${settings}
  </div>`;
}

function buildRecentListHtml() {
  const pending = state.pendingAdds.map(renderPendingRow);
  const done = state.recentCards.map(renderCardRow);
  const items = pending.concat(done).slice(0, 8);
  return items.length ? items.join('') : `<div class="empty"><p>No words yet — add your first one below.</p></div>`;
}

function renderCardRow(c) {
  return `
  <div class="row" data-action="open-card" data-id="${c.id}">
    <div class="row-main row-main--inline">
      <span class="row-title">${esc(c.word)}</span>
      <span class="row-sub">${esc(c.translation || '')}</span>
    </div>
    <span class="dot dot-${c.category}"></span>
  </div>`;
}

function renderPendingRow(entry) {
  if (entry.status === 'error') {
    return `
    <div class="row row-error">
      <div class="row-main">
        <div class="row-title">${esc(entry.word)}</div>
        <div class="row-sub">${esc(entry.error)}</div>
      </div>
      <div class="row-actions">
        <button class="btn btn-sm btn-secondary" data-action="retry-add" data-local-id="${entry.localId}">Retry</button>
        <button class="btn-icon" data-action="dismiss-add" data-local-id="${entry.localId}">✕</button>
      </div>
    </div>`;
  }
  return `
  <div class="row row-pending">
    <div class="row-main"><div class="row-title">${esc(entry.word)}</div></div>
    <div class="spinner"></div>
  </div>`;
}

function renderRecentList() {
  const el = document.getElementById('recent-list');
  if (el) el.innerHTML = buildRecentListHtml();
}

// Mirrors the interval arithmetic in backend/app/services/srs_service.py::
// compute_next_review (kept in sync by hand — this is only a client-side
// preview label for the rating buttons; the server response is always the
// actual source of truth for what a rating does to the card).
function previewIntervalDays(card, rating) {
  if (rating === 'again') return 1;
  if (card.repetitions === 0) return 1;
  if (card.repetitions === 1) return 6;
  return Math.round(card.interval_days * card.ease_factor);
}

function intervalLabel(days) {
  if (days === 1) return '1 day';
  if (days < 30) return `${days} days`;
  const m = Math.round(days / 30);
  return m < 12 ? `${m} mo` : `${Math.round(days / 365 * 10) / 10} yr`;
}

// ── View: Study ────────────────────────────────────────────────────────────
// One screen, no page scroll: header (progress, info, delete) → word → stage
// (tap anywhere in it to reveal the next step; scrolls inside if a card is
// long) → footer pinned above the tab bar ("Show all", then the ratings).
const ICON_INFO  = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';

function viewStudy() {
  const cards = state.dueCards;
  const total = state.sessionTotal;
  const done  = state.sessionRated;

  if (cards.length === 0) {
    return `
    <div class="screen screen--tabbed">
      <div class="complete-screen">
        <div class="big-emoji">🎉</div>
        <h2>Session complete!</h2>
        <p>You reviewed ${done} card${done !== 1 ? 's' : ''}.</p>
        <button class="btn btn-primary" style="margin-top:1rem;max-width:240px" data-action="tab" data-view="home">Back to home</button>
      </div>
    </div>`;
  }

  const card = cards[state.studyIndex];
  const step = state.revealStep;
  const pct  = total > 0 ? Math.round((done / total) * 100) : 0;

  const examplesHtml = step >= 1 ? (card.source_type === 'series' ? seriesExampleHtml(card) : `
    <div class="study-section examples">
      <div class="study-section-label">Examples</div>
      <p>${highlight(card.example_1, card.word)}</p>
      <p>${highlight(card.example_2, card.word)}</p>
    </div>`) : '';

  const explanationHtml = step >= 2 ? `
    <div class="study-section">
      <div class="study-section-label">Meaning</div>
      <p>${highlight(card.explanation, card.word)}</p>
    </div>` : '';

  const translationHtml = step >= 3 ? `
    <div class="study-section study-translation">
      <div class="study-section-label">Translation</div>
      <p>${highlight(card.translation, card.word)}</p>
    </div>` : '';

  const hint = step === 0 ? 'Tap to see it in context' : step === 1 ? 'Tap for the meaning' : 'Tap for the translation';

  const footerHtml = step >= 3 ? `
    <div class="rating-row">
      <button class="btn rating-btn rating-again" data-action="rate" data-rating="again">
        <span>Forgot</span><span class="rating-btn-sub">again in this session</span>
      </button>
      <button class="btn rating-btn rating-good" data-action="rate" data-rating="good">
        <span>Got it</span><span class="rating-btn-sub">next in ${intervalLabel(previewIntervalDays(card, 'good'))}</span>
      </button>
    </div>` : `
    <div class="reveal-row">
      <span class="reveal-hint">${hint}</span>
      <button class="btn btn-secondary btn-sm reveal-all" data-action="reveal-all">Show all</button>
    </div>`;

  return `
  <div class="study-screen">
    <div class="study-head">
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <span class="progress-text">${done}/${total}</span>
      <button class="btn btn-icon" data-action="view-studied-card" aria-label="Card details">${ICON_INFO}</button>
      <button class="btn btn-icon btn-icon-danger" data-action="study-delete" aria-label="Delete card">${ICON_TRASH}</button>
    </div>

    <div class="study-stage ${step < 3 ? 'is-tappable' : ''}" ${step < 3 ? 'data-action="reveal"' : ''}>
      ${card._relearn ? '<div class="relearn-tag">once more</div>' : ''}
      <div class="study-word">${esc(card.word)}</div>
      ${examplesHtml}
      ${explanationHtml}
      ${translationHtml}
      ${step === 0 ? '<div class="stage-empty">?</div>' : ''}
    </div>

    <div class="study-footer">${footerHtml}</div>
  </div>`;
}

// ── View: Cards list ───────────────────────────────────────────────────────
function viewCards() {
  const cats = [
    { key: null,        label: 'All' },
    { key: 'new',       label: 'New' },
    { key: 'learning',  label: 'Learning' },
    { key: 'learned',   label: 'Learned' },
  ];

  const tabs = cats.map(c => `
    <button class="chip ${state.listCategory === c.key ? 'active' : ''}"
            data-action="filter" data-cat="${c.key ?? ''}">
      ${c.label}
    </button>`).join('');

  return `
  <div class="screen screen--tabbed">
    <div class="topbar">
      <h1>Cards</h1>
    </div>
    <div class="field-block">
      <input id="cards-search" class="input" type="search" placeholder="Search word or translation…"
             autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(state.cardSearch)}" />
    </div>
    <div class="chip-row" style="margin-bottom:0.875rem">${tabs}</div>
    <div class="list" id="cards-list">${buildCardsListHtml()}</div>
  </div>`;
}

function dueLabel(c) {
  if (c.category === 'new') return 'new';
  if (!c.next_review_at) return '';
  const days = Math.round((new Date(c.next_review_at) - new Date()) / 86400000);
  if (days <= 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due in ${days}d`;
}

function buildCardsListHtml() {
  const q = state.cardSearch.trim().toLowerCase();
  const filtered = q
    ? state.listCards.filter(c => c.word.toLowerCase().includes(q) || c.translation.toLowerCase().includes(q))
    : state.listCards;

  if (filtered.length === 0) {
    return q
      ? `<div class="empty"><p>No matches for "${esc(state.cardSearch.trim())}".</p></div>`
      : `<div class="empty"><p>No cards here yet.</p></div>`;
  }

  return filtered.map(c => `
    <div class="row" data-action="open-card" data-id="${c.id}">
      <div class="row-main">
        <div class="row-title">${esc(c.word)}</div>
        <div class="row-sub">${esc(c.translation)}</div>
      </div>
      <div class="row-meta-row">
        <span class="dot dot-${c.category}"></span>
        <span class="row-meta">${dueLabel(c)}</span>
      </div>
    </div>`).join('');
}

function renderCardsList() {
  const el = document.getElementById('cards-list');
  if (el) el.innerHTML = buildCardsListHtml();
}

// ── View: Card detail / edit ───────────────────────────────────────────────
function viewDetail() {
  const c = state.detailCard;
  if (!c) return '<div class="screen"><p style="padding:2rem">Loading…</p></div>';

  const isDirty = Object.keys(state.detailEdits).length > 0;

  // Read mode by default; tapping a field's text switches it (permanently,
  // for the rest of this visit) into an editable textarea — see handleClick's
  // 'edit-field' case for why there's no auto-revert-to-read on blur.
  const field = (key, label) => {
    const val = state.detailEdits[key] ?? c[key];
    const editing = !!state.editingFields[key];
    const body = editing
      ? `<textarea rows="2" data-field="${key}" class="input" autofocus>${esc(val)}</textarea>`
      : `<div class="detail-field-body" data-action="edit-field" data-field="${key}">${esc(val)}</div>`;
    return `
    <div class="detail-field">
      <div class="detail-field-head">
        <div class="detail-field-label">${label}</div>
        <button class="btn-icon" data-action="regen-field" data-field="${key}" aria-label="Regenerate ${label}">
          <span id="spin-${key}" class="regen-icon">↺</span>
        </button>
      </div>
      ${body}
    </div>`;
  };

  const menu = state.detailMenuOpen ? `
    <div class="sheet-backdrop" data-action="close-menu"></div>
    <div class="sheet">
      <button class="sheet-action" data-action="regen-all">↺ Regenerate all</button>
      <button class="sheet-action danger" data-action="delete-card">Delete card</button>
      <button class="sheet-action cancel" data-action="close-menu">Cancel</button>
    </div>` : '';

  return `
  <div class="screen">
    <div class="topbar">
      <button class="btn-icon" data-action="back">←</button>
      <h1>${esc(c.word)}</h1>
      <button class="btn-icon" data-action="open-menu">⋯</button>
    </div>

    <div class="detail-word">${esc(c.word)}</div>
    ${c.source_type === 'series' ? seriesExampleHtml(c) : ''}

    ${field('translation',  'Translation')}
    ${field('explanation',  'Explanation')}
    ${field('example_1',    'Example 1')}
    ${field('example_2',    'Example 2')}

    <div class="detail-meta">
      <span class="dot dot-${c.category}" style="display:inline-block;margin-right:6px"></span><b>${c.category}</b>
      ${c.next_review_at ? ` · next ${fmtDate(c.next_review_at)}` : ''}
      · interval ${c.interval_days}d · ease ${c.ease_factor.toFixed(2)}
    </div>

    ${isDirty ? `
    <div class="save-bar">
      <button class="btn btn-secondary" data-action="discard-edits">Discard</button>
      <button class="btn btn-primary" data-action="save-card">Save</button>
    </div>` : ''}

    ${menu}
  </div>`;
}

// ── Events ─────────────────────────────────────────────────────────────────
// A single delegated listener attached once at boot. Screens are re-rendered
// via innerHTML, but #app itself is never replaced, so this keeps working
// across every render without needing to be re-attached (the previous
// `{ once: true }` + re-attach-on-every-click pattern was fragile: any branch
// that forgot to call attachEvents() again would silently stop responding to
// clicks until the next full render).
function initEvents() {
  const app = document.getElementById('app');
  app.addEventListener('click', handleClick);
  app.addEventListener('input', handleInput);
  app.addEventListener('keydown', handleKeydown);
}

function handleInput(e) {
  if (e.target.dataset.field && e.target.matches('textarea')) {
    state.detailEdits[e.target.dataset.field] = e.target.value;
  }
  if (e.target.id === 'add-input') {
    e.target.classList.remove('input-error');
    const hint = document.getElementById('add-hint');
    if (hint) hint.hidden = true;
  }
  if (e.target.id === 'cards-search') {
    state.cardSearch = e.target.value;
    renderCardsList();
  }
}

function handleKeydown(e) {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'add-input') { doAddWord(); return; }
  if (e.target.id === 'auth-email') { document.getElementById('auth-password')?.focus(); return; }
  if (e.target.id === 'auth-password') { doAuth(); return; }
}

async function handleClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el) return;

  const action = el.dataset.action;

  try {
    switch (action) {
      case 'auth-submit':    await doAuth(); break;
      case 'auth-toggle':
        state.authMode = state.authMode === 'login' ? 'register' : 'login';
        render();
        return;

      case 'logout':
        state.settingsOpen = false;
        clearToken();
        state.dueCards = [];
        replaceRoute('auth', { authMode: 'login' });
        break;

      case 'tab':            if (confirmLeaveIfDirty()) goTab(el.dataset.view); break;
      case 'start-study':    goTab('study'); break;
      case 'back':           if (confirmLeaveIfDirty()) history.back(); break;

      case 'add-word':       doAddWord(); return; // sync: clears+refocuses input immediately, add runs in background
      case 'retry-add':      retryAdd(Number(el.dataset.localId)); return;
      case 'dismiss-add':    dismissAdd(Number(el.dataset.localId)); return;

      case 'reveal':
        if (state.revealStep < 3) { state.revealStep++; render(); }
        return;

      case 'reveal-all':
        state.revealStep = 3;
        render();
        return;

      case 'study-delete':   studyDelete(); return;

      case 'rate':           await doRate(el.dataset.rating); break;

      case 'view-studied-card':
        openDetail(state.dueCards[state.studyIndex]);
        return;

      case 'filter': {
        const cat = el.dataset.cat || null;
        state.listCategory = cat;
        await loadCards();
        render();
        return;
      }

      case 'open-card': {
        const card = await api.get(el.dataset.id);
        openDetail(card);
        return;
      }

      case 'edit-field':
        state.editingFields[el.dataset.field] = true;
        render();
        document.querySelector(`textarea[data-field="${el.dataset.field}"]`)?.focus();
        return;

      case 'discard-edits':
        state.detailEdits = {};
        state.editingFields = {};
        render();
        return;

      case 'open-settings':  state.settingsOpen = true;  render(); return;
      case 'close-settings': state.settingsOpen = false; render(); return;
      case 'open-menu':      state.detailMenuOpen = true;  render(); return;
      case 'close-menu':     state.detailMenuOpen = false; render(); return;

      case 'save-card':      await doSaveCard(); break;
      case 'regen-field':    await doRegenField(el.dataset.field); break;
      case 'regen-all':      state.detailMenuOpen = false; await doRegenAll(); break;
      case 'delete-card':    state.detailMenuOpen = false; await doDeleteCard(); break;
    }
  } catch (err) {
    showToast(err.message, 'error');
    render();
  }
}

// ── Actions ────────────────────────────────────────────────────────────────
async function doAuth() {
  const email    = document.getElementById('auth-email')?.value.trim();
  const password = document.getElementById('auth-password')?.value;
  if (!email || !password) { showToast('Enter email and password', 'error'); return; }

  showLoading(state.authMode === 'login' ? 'Logging in…' : 'Creating account…');
  try {
    const { access_token } = state.authMode === 'login'
      ? await api.login(email, password)
      : await api.register(email, password);
    setToken(access_token);
    hideLoading();
    replaceRoute('home');
  } catch (err) {
    hideLoading();
    throw err;
  }
}

function doAddWord() {
  const input = document.getElementById('add-input');
  const word = input ? input.value.trim() : '';
  const hint = document.getElementById('add-hint');

  if (!word) {
    input?.classList.add('input-error');
    if (hint) hint.hidden = false;
    input?.focus();
    return;
  }

  input.classList.remove('input-error');
  if (hint) hint.hidden = true;
  input.value = '';
  input.focus(); // stays focused — renderRecentList() below only touches #recent-list, never the composer

  startAdd(word);
}

function startAdd(word) {
  const localId = ++pendingAddSeq;
  state.pendingAdds.unshift({ localId, word, status: 'pending' });
  renderRecentList();

  api.create(word).then(card => {
    state.pendingAdds = state.pendingAdds.filter(p => p.localId !== localId);
    state.recentCards = [card, ...state.recentCards.filter(c => c.id !== card.id)];
    renderRecentList();
    showToast(`"${card.word}" added`, 'success', {
      actionLabel: 'Edit',
      onAction: () => openDetail(card),
    });
  }).catch(err => {
    const entry = state.pendingAdds.find(p => p.localId === localId);
    if (entry) { entry.status = 'error'; entry.error = err.message; }
    renderRecentList();
  });
}

function retryAdd(localId) {
  const entry = state.pendingAdds.find(p => p.localId === localId);
  if (!entry) return;
  entry.status = 'pending';
  entry.error = undefined;
  renderRecentList();
  api.create(entry.word).then(card => {
    state.pendingAdds = state.pendingAdds.filter(p => p.localId !== localId);
    state.recentCards = [card, ...state.recentCards.filter(c => c.id !== card.id)];
    renderRecentList();
    showToast(`"${card.word}" added`, 'success', {
      actionLabel: 'Edit',
      onAction: () => openDetail(card),
    });
  }).catch(err => {
    entry.status = 'error';
    entry.error = err.message;
    renderRecentList();
  });
}

function dismissAdd(localId) {
  state.pendingAdds = state.pendingAdds.filter(p => p.localId !== localId);
  renderRecentList();
}

// Forgot: the card is graded once (back to tomorrow, ease −0.2) and goes to
// the end of this session's queue; it leaves the session only after "Got it".
// Repeats inside the session are not sent to the server — the first grade
// already scheduled the card for tomorrow.
async function doRate(rating) {
  const i = state.studyIndex;
  const card = state.dueCards[i];
  const wasLearned = card.category === 'learned';
  if (!card._relearn) {
    const updated = await api.review(card.id, rating);
    if (updated && typeof updated === 'object') Object.assign(card, updated);
  }
  state.dueCards.splice(i, 1);
  if (rating === 'again') {
    card._relearn = true;
    state.dueCards.push(card);
  } else {
    state.sessionRated++;
  }
  state.revealStep = 0;
  if (state.studyIndex >= state.dueCards.length) state.studyIndex = 0;
  render();
  if (rating === 'again' && wasLearned) showToast('back to learning', 'info');
}

// Delete from Study: the card leaves the session at once, the real DELETE is
// sent when the Undo toast expires (or earlier if the page is hidden, another
// card is deleted, or the due list is refetched).
let pendingDelete = null; // { card, index, timer }

function flushPendingDelete() {
  if (!pendingDelete) return;
  const { card, timer } = pendingDelete;
  clearTimeout(timer);
  pendingDelete = null;
  api.del(card.id).catch(err => showToast(err.message, 'error'));
}

function studyDelete() {
  flushPendingDelete();
  const index = state.studyIndex;
  const [card] = state.dueCards.splice(index, 1);
  if (!card) return;
  state.sessionTotal = Math.max(0, state.sessionTotal - 1);
  state.revealStep = 0;
  if (state.studyIndex >= state.dueCards.length) state.studyIndex = 0;
  pendingDelete = { card, index, timer: setTimeout(flushPendingDelete, 5000) };
  render();
  showToast(`Deleted "${card.word}"`, 'success', {
    actionLabel: 'Undo',
    duration: 5000,
    onAction: () => {
      if (!pendingDelete || pendingDelete.card !== card) return;
      clearTimeout(pendingDelete.timer);
      pendingDelete = null;
      state.dueCards.splice(Math.min(index, state.dueCards.length), 0, card);
      state.studyIndex = Math.min(index, state.dueCards.length - 1);
      state.sessionTotal++;
      state.revealStep = 0;
      if (state.view === 'study') render();
    },
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingDelete();
});

function hasUnsavedEdits() {
  return state.view === 'detail' && Object.keys(state.detailEdits).length > 0;
}

function confirmLeaveIfDirty() {
  return !hasUnsavedEdits() || confirm('Discard unsaved changes to this card?');
}

const REGEN_FIELDS = ['example_1', 'example_2', 'explanation', 'translation'];

async function doSaveCard() {
  const edits = state.detailEdits;
  if (Object.keys(edits).length === 0) { showToast('Nothing to save'); return; }
  showLoading('Saving…');
  try {
    state.detailCard = await api.update(state.detailCard.id, edits);
    state.detailEdits = {};
    state.editingFields = {};
    hideLoading();
    render();
    showToast('Saved!', 'success');
  } catch (err) {
    hideLoading();
    throw err;
  }
}

function offerUndo(previousValues) {
  showToast('Regenerated', 'success', {
    actionLabel: 'Undo',
    duration: 10000,
    onAction: async () => {
      try {
        state.detailCard = await api.update(state.detailCard.id, previousValues);
        render();
        showToast('Reverted', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    },
  });
}

async function doRegenField(field) {
  const spin = document.getElementById(`spin-${field}`);
  spin?.classList.add('spinning');
  const previousValues = { [field]: state.detailCard[field] };
  try {
    state.detailCard = await api.regen(state.detailCard.id, field);
    delete state.detailEdits[field];
  } finally {
    spin?.classList.remove('spinning');
  }
  render();
  offerUndo(previousValues);
}

async function doRegenAll() {
  const previousValues = Object.fromEntries(REGEN_FIELDS.map(f => [f, state.detailCard[f]]));
  showLoading('Regenerating…');
  try {
    state.detailCard = await api.regen(state.detailCard.id, null);
    state.detailEdits = {};
    state.editingFields = {};
    hideLoading();
    render();
    offerUndo(previousValues);
  } catch (err) {
    hideLoading();
    throw err;
  }
}

async function doDeleteCard() {
  if (!confirm(`Delete "${state.detailCard.word}"? This cannot be undone.`)) return;
  await api.del(state.detailCard.id);
  showToast('Deleted', 'success');
  history.back();
}

// ── UI helpers ─────────────────────────────────────────────────────────────
const TOAST_ICONS = { success: '✓', error: '⚠', info: 'ℹ' };

function showToast(msg, type = 'info', opts = {}) {
  document.querySelectorAll('.toast-stack').forEach(t => t.remove());
  const { actionLabel, onAction, duration = actionLabel ? 5000 : 3000 } = opts;

  const hasTabbar  = ['home', 'study', 'cards'].includes(state.view);
  const hasSaveBar = !!document.querySelector('.save-bar');

  const stack = document.createElement('div');
  // Study keeps its buttons right above the tab bar, so its toasts go on top
  const onStudy    = state.view === 'study';
  stack.className = `toast-stack ${hasTabbar ? '' : 'toast-stack--flush'} ${hasSaveBar ? 'toast-stack--above-savebar' : ''} ${onStudy ? 'toast-stack--top' : ''}`;

  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.innerHTML = `<span class="toast-icon">${TOAST_ICONS[type] || ''}</span><span class="toast-msg">${esc(msg)}</span>` +
    (actionLabel ? `<button class="toast-action">${esc(actionLabel)}</button>` : '');
  stack.appendChild(t);
  document.body.appendChild(stack);

  if (actionLabel && onAction) {
    t.querySelector('.toast-action').addEventListener('click', () => {
      stack.remove();
      onAction();
    });
  }
  setTimeout(() => stack.remove(), duration);
}

function showLoading(msg = 'Loading…') {
  hideLoading();
  const overlay = document.createElement('div');
  overlay.className = 'loading-overlay';
  overlay.id = 'loading-overlay';
  overlay.innerHTML = `<div class="spinner spinner-lg"></div><p>${esc(msg)}</p>`;
  document.body.appendChild(overlay);
}

function hideLoading() {
  document.getElementById('loading-overlay')?.remove();
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlight(text, word) {
  if (!text || !word) return esc(text);
  const re = new RegExp(esc(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return esc(text).replace(re, m => `<span class="word-hi">${m}</span>`);
}

function fmtDate(iso) {
  const d = new Date(iso);
  const now = new Date();
  const days = Math.round((d - now) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days > 1 && days < 7) return `in ${days}d`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// ── Keyboard offset ──────────────────────────────────────────────────────
// iOS resizes the visual viewport (not the layout viewport) when the
// keyboard opens, so plain `position: fixed; bottom: 0` bars can end up
// hidden behind it. Track the gap and expose it as --kb-offset, which the
// tabbar/composer/toast-stack CSS already adds into their `bottom` values.
function initKeyboardOffsetFix() {
  const vv = window.visualViewport;
  if (!vv) return;
  const update = () => {
    const offset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty('--kb-offset', `${offset}px`);
  };
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  update();
}

// ── Boot ───────────────────────────────────────────────────────────────────
initEvents();
initKeyboardOffsetFix();

const initialView = getToken() ? 'home' : 'auth';
history.replaceState({ view: initialView, payload: { authMode: 'login' } }, '', `#${initialView}`);
Object.assign(state, { view: initialView, authMode: 'login' });
refresh();
