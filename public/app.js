// The whole client. Loaded in <head> so the theme is set before the first paint; the rest waits for the page.

const root = document.documentElement;
const store = (s, k, v) => { try { if (v === undefined) return s.getItem(k); s.setItem(k, v); } catch { return null; } };
root.dataset.theme = store(localStorage, 'pointing_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

const DECK = ['0', '½', '1', '2', '3', '5', '8', '13', '20', '40', '100', '?', '☕'];
const $ = (id) => document.getElementById(id);
// A cup of tea in ink, for the "need a break" card.
const CUP = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 10.5h12.5c0 4.6-2.6 8-6.25 8s-6.25-3.4-6.25-8z"/><path d="M17 12.2c1.9-.4 3 .5 2.8 1.8-.2 1.4-1.6 2.1-3.4 1.7"/><path d="M5.5 21h11"/><path d="M9 3.6c-.8.9.8 1.7 0 2.8M12.6 3c-.8.9.8 1.7 0 2.8"/></svg>';
/** A card's face: the value as text, or the cup. */
function face(v) {
  if (v !== '☕') return v;
  const t = document.createElement('template');
  t.innerHTML = CUP; // a constant, never user input
  return t.content.firstChild;
}
/** Builds an element. Text always goes in as text, never as HTML. */
function h(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
}

let room, token, me, es, state;
let myVote = null;
let retry = 1000;
let editing = false;
let storyTimer = null;

document.addEventListener('DOMContentLoaded', () => {
  $('theme').onclick = () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    store(localStorage, 'pointing_theme', root.dataset.theme);
  };
  const m = /^\/r\/([a-z0-9-]{4,32})$/.exec(location.pathname);
  if (!m) return home();
  room = m[1];
  setupRoom();
  const saved = JSON.parse(store(sessionStorage, `pointing:${room}`) || 'null');
  if (saved) {
    ({ token, id: me } = saved);
    connect();
  } else showJoin();
});

function show(id) {
  for (const s of ['home', 'join', 'room']) $(s).hidden = s !== id;
}

// ---- home

function home() {
  show('home');
  $('start').onclick = () => {
    const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
    location.href = '/r/' + Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => abc[b % abc.length]).join('');
  };
  $('code-form').onsubmit = (e) => {
    e.preventDefault();
    const m = /([a-z0-9-]{4,32})\/?$/.exec($('code').value.trim().toLowerCase());
    if (m) location.href = '/r/' + m[1];
    else $('code').focus();
  };
}

// ---- joining

function showJoin(error) {
  const mine = state?.people.find((p) => p.id === me);
  $('join-title').textContent = editing ? 'You' : 'Join the session';
  $('join-sub').hidden = editing;
  $('join-btn').textContent = editing ? 'Save' : 'Join';
  $('join-cancel').hidden = !editing;
  $('name').value = mine?.name || store(localStorage, 'pointing_name') || '';
  $('observer').checked = mine ? mine.observer : store(localStorage, 'pointing_observer') === '1';
  $('join-err').hidden = !error;
  $('join-err').textContent = error || '';
  show('join');
  $('name').focus();
}

async function submitJoin(e) {
  e.preventDefault();
  const name = $('name').value.trim();
  const observer = $('observer').checked;
  if (!name) return $('name').focus();
  store(localStorage, 'pointing_name', name);
  store(localStorage, 'pointing_observer', observer ? '1' : '0');
  if (editing) {
    editing = false;
    await act({ type: 'profile', name, observer });
    return state ? render() : show('room');
  }
  $('join-btn').disabled = true;
  const r = await post('join', { name, observer });
  $('join-btn').disabled = false;
  if (!r.ok) return showJoin(r.error);
  seat(r);
  connect();
}

function seat(r) {
  ({ token, id: me } = r);
  myVote = null;
  store(sessionStorage, `pointing:${room}`, JSON.stringify({ token, id: me }));
}

/** Our seat is gone (the server restarted, or we were away too long): take a new one under the same name. */
async function rejoin() {
  const name = store(localStorage, 'pointing_name');
  if (!name) return showJoin();
  status('Reconnecting…');
  await new Promise((ok) => setTimeout(ok, retry));
  retry = Math.min(retry * 2, 30_000);
  const r = await post('join', { name, observer: store(localStorage, 'pointing_observer') === '1' });
  if (r.ok) {
    seat(r);
    connect();
  } else if (r.status === 400 || r.status === 409) showJoin(r.error);
  else rejoin();
}

// ---- talking to the server

async function post(path, data) {
  try {
    const res = await fetch(`/api/r/${room}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && path === 'act' ? { 'X-Token': token } : {}) },
      body: JSON.stringify(data),
    });
    const body = res.status === 204 ? {} : await res.json().catch(() => ({}));
    return res.ok ? { ok: true, ...body } : { ok: false, status: res.status, error: body.error || 'Something went wrong.' };
  } catch {
    return { ok: false, status: 0, error: "Can't reach the server." };
  }
}

async function act(a) {
  const r = await post('act', a);
  if (r.status === 404) rejoin();
  else if (!r.ok) status(r.error);
}

function connect() {
  es?.close();
  es = new EventSource(`/api/r/${room}/events?token=${encodeURIComponent(token)}`);
  es.onmessage = (e) => {
    retry = 1000;
    state = JSON.parse(e.data);
    if (!editing) render();
  };
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) rejoin(); // refused: the seat is gone
    else status('Reconnecting…'); // dropped: the browser retries by itself
  };
}

// ---- the room

const status = (text) => ($('status').textContent = text);

function setupRoom() {
  $('join-form').onsubmit = submitJoin;
  $('join-cancel').onclick = () => {
    editing = false;
    render();
  };
  $('edit').onclick = () => {
    editing = true;
    showJoin();
  };
  $('vote-instead').onclick = () => act({ type: 'profile', name: state.people.find((p) => p.id === me).name, observer: false });
  $('share').hidden = false;
  $('share').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.origin + location.pathname);
      $('share').textContent = 'Copied';
    } catch {
      $('share').textContent = location.pathname.slice(3);
    }
    setTimeout(() => ($('share').textContent = 'Copy link'), 1800);
  };

  for (const v of DECK) {
    const b = h('button', 'pcard', face(v));
    b.type = 'button';
    b.dataset.v = v;
    b.setAttribute('aria-label', v === '☕' ? 'Need a break' : v === '?' ? 'Not sure' : `${v} points`);
    b.onclick = () => {
      myVote = myVote === v ? null : v;
      paintDeck();
      act({ type: 'vote', value: myVote });
    };
    $('deck').append(b);
  }
  $('reveal').onclick = () => act({ type: 'reveal' });
  $('clear').onclick = () => {
    myVote = null;
    paintDeck();
    act({ type: 'clear' });
  };

  const sendStory = () => {
    clearTimeout(storyTimer);
    storyTimer = null;
    if ($('story').value.trim() !== state?.story) act({ type: 'story', text: $('story').value });
  };
  $('story').oninput = () => {
    clearTimeout(storyTimer);
    storyTimer = setTimeout(sendStory, 350);
  };
  $('story').onblur = sendStory;
  $('story').onkeydown = (e) => e.key === 'Enter' && $('story').blur();
}

function paintDeck(observer) {
  for (const b of $('deck').children) {
    b.setAttribute('aria-pressed', String(b.dataset.v === myVote));
    if (observer !== undefined) b.disabled = observer;
  }
}

function render() {
  show('room');
  const { people, revealed } = state;
  const mine = people.find((p) => p.id === me);
  if (!mine?.voted || mine.observer) myVote = null; // someone cleared the votes
  if (revealed && mine?.vote) myVote = mine.vote;
  paintDeck(!!mine?.observer);
  $('watching').hidden = !mine?.observer;
  if (document.activeElement !== $('story') && !storyTimer) $('story').value = state.story;
  document.title = state.story ? `${state.story} · pointing` : 'pointing';

  const voters = people.filter((p) => !p.observer);
  const voted = voters.filter((p) => p.voted);
  $('reveal').disabled = revealed || voted.length === 0;
  $('clear').disabled = !revealed && voted.length === 0;
  status(!revealed && voters.length > 1 && voted.length === voters.length ? "Everyone's in." : '');

  // the table: voters first, then the people watching
  const order = [...voters, ...people.filter((p) => p.observer)];
  $('people').replaceChildren(
    ...order.map((p) => {
      let card;
      if (p.observer) card = h('span', 'vote none', 'watching');
      else if (revealed && p.vote) card = h('span', 'vote shown', face(p.vote));
      else card = h('span', p.voted ? 'vote in' : 'vote');
      card.setAttribute('aria-label', p.observer ? 'watching' : revealed ? `voted ${p.vote ?? 'nothing'}` : p.voted ? 'voted' : 'thinking');
      return h('li', p.online ? '' : 'away', h('span', 'name', p.name), p.id === me && h('span', 'tag', 'you'), !p.online && h('span', 'tag', 'away'), card);
    }),
  );

  $('result').replaceChildren(...(revealed ? result(voters) : progress(voters, voted)));
}

function progress(voters, voted) {
  const dots = h('div', 'dots', ...voters.map((p) => h('i', p.voted ? 'on' : '')));
  const text = voters.length ? `${voted.length} of ${voters.length} voted` : 'Nobody is voting yet.';
  return [h('p', 'progress', text), voters.length > 0 && dots, h('p', 'small muted', 'Votes stay face down until someone shows them.')].filter(Boolean);
}

function result(voters) {
  const votes = voters.map((p) => p.vote).filter(Boolean);
  if (!votes.length) return [h('p', 'progress', 'No votes this round.')];
  const nums = votes.map((v) => (v === '½' ? 0.5 : Number(v))).filter((n) => Number.isFinite(n));
  const avg = nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10 : null;
  const agreed = votes.length > 1 && votes.every((v) => v === votes[0]);

  const counts = new Map();
  for (const v of votes) counts.set(v, (counts.get(v) || 0) + 1);
  const most = Math.max(...counts.values());
  const rows = [...counts].sort((a, b) => b[1] - a[1] || DECK.indexOf(a[0]) - DECK.indexOf(b[0]));
  const dist = h('ul', 'dist', ...rows.map(([v, n]) => {
    const bar = h('span', 'bar');
    bar.style.width = `${(n / most) * 100}%`;
    return h('li', '', h('span', 'k', face(v)), h('span', 'track', bar), h('span', 'n', String(n)));
  }));

  const head = h('div', 'avg-row',
    h('div', '', h('div', 'avg', avg === null ? '–' : String(avg)), h('div', 'avg-label', 'average')),
    agreed && Object.assign(h('span', 'seal', 'agreed'), { title: 'Everyone agrees' }),
  );
  return [head, dist];
}
