// Ten people in one room on bad networks. Run against a local server (default) or a deployed one:
//   node test/stress.ts                     starts its own server; each person gets their own IP
//   node test/stress.ts https://example.com one IP for everyone, like an office behind NAT
// Exits 1 if any check fails. Not part of `npm test`: it takes about a minute.

import assert from 'node:assert/strict';
import { connect as tcp } from 'node:net';
import { connect as tls } from 'node:tls';
import type { AddressInfo } from 'node:net';

const remote = process.argv[2];
const PEOPLE = 10;
const GRACE = 20_000;
let base = remote?.replace(/\/$/, '') ?? '';
let stopServer = () => {};
if (!remote) {
  process.env.POINTING_TRUST_PROXY = '1'; // so each fake person can have their own address
  const { start } = await import('../server/index.ts');
  const server = start(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stopServer = () => (server.closeAllConnections(), server.close());
}

// ---- a fake person: a seat, any number of event streams, and the last state each stream saw

type Snap = { story: string; revealed: boolean; cards: string[]; preset: string; people: { id: string; name: string; online: boolean; voted: boolean; vote: string | null; observer: boolean }[] };
const statuses: Record<string, number> = {};
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function post(path: string, body: unknown, opts: { token?: string; ip?: string; raw?: string; type?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': opts.type ?? 'application/json' };
  if (opts.token) headers['X-Token'] = opts.token;
  if (opts.ip) headers['X-Forwarded-For'] = opts.ip;
  for (let tries = 0; ; tries++) {
    const res = await fetch(base + path, { method: 'POST', headers, body: opts.raw ?? JSON.stringify(body) });
    statuses[res.status] = (statuses[res.status] ?? 0) + 1;
    // Like the page, a person who is told to slow down tries again a moment later.
    if (res.status === 429 && tries < 20 && !opts.raw) {
      await res.body?.cancel();
      await sleep(250 + Math.random() * 250);
      continue;
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
}

class Stream {
  last: Snap | null = null;
  frames = 0;
  ac = new AbortController();
  closed: Promise<void>;
  status = 0;
  onFrame: ((s: Snap, at: number) => void) | null = null;
  constructor(token: string, ip?: string) {
    let opened!: () => void;
    this.opened = new Promise((ok) => (opened = ok));
    this.closed = (async () => {
      try {
        const res = await fetch(`${base}/api/r/${room}/events?token=${encodeURIComponent(token)}`, {
          signal: this.ac.signal, headers: ip ? { 'X-Forwarded-For': ip } : {},
        });
        this.status = res.status;
        opened();
        if (res.status !== 200) return void (await res.body?.cancel());
        let buf = '';
        for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!data) continue;
            this.last = JSON.parse(data.slice(6));
            this.frames++;
            this.onFrame?.(this.last!, performance.now());
          }
        }
      } catch (e) {
        if ((e as Error).name !== 'AbortError') throw e;
      } finally {
        opened();
      }
    })();
  }
  opened: Promise<void>;
  /** Drops the connection the way a closed laptop or a dead wifi does: no goodbye. */
  drop() {
    this.ac.abort();
    return this.closed;
  }
}

class Person {
  token = '';
  id = '';
  streams: Stream[] = [];
  vote: string | null = null;
  ip: string | undefined;
  name: string;
  constructor(name: string, n: number) {
    this.name = name;
    this.ip = remote ? undefined : `10.0.0.${n + 1}`;
  }
  async join() {
    const r = await post(`/api/r/${room}/join`, { name: this.name }, { ip: this.ip });
    assert.equal(r.status, 200, `${this.name} joins: ${JSON.stringify(r.body)}`);
    ({ token: this.token, id: this.id } = r.body);
  }
  async open() {
    const s = new Stream(this.token, this.ip);
    this.streams.push(s);
    await s.opened;
    return s;
  }
  act(a: object) {
    return post(`/api/r/${room}/act`, a, { token: this.token, ip: this.ip });
  }
  async setVote(v: string | null) {
    const r = await this.act({ type: 'vote', value: v });
    if (r.status === 204) this.vote = v;
    return r;
  }
  get view() {
    return this.streams.findLast((s) => s.last)?.last ?? null;
  }
  async leave() {
    await Promise.all(this.streams.map((s) => s.drop()));
    this.streams = [];
  }
}

// ---- checks

const results: { name: string; ok: boolean; ms: number; note?: string }[] = [];
async function check(name: string, fn: () => Promise<string | void>) {
  const t = performance.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, ms: performance.now() - t, note: note || undefined });
    console.log(`  ok    ${name}${note ? `  (${note})` : ''}`);
  } catch (e) {
    results.push({ name, ok: false, ms: performance.now() - t, note: (e as Error).message });
    console.log(`  FAIL  ${name}\n        ${(e as Error).message.split('\n').join('\n        ')}`);
  }
}

/** Waits until every open stream shows the same state and `ok` holds for it. */
async function settle(people: Person[], ok: (s: Snap) => boolean, ms = 5000) {
  const until = performance.now() + ms;
  for (;;) {
    const views = people.flatMap((p) => p.streams.filter((s) => s.status === 200 && s.last).map((s) => JSON.stringify(s.last)));
    const same = views.length > 0 && views.every((v) => v === views[0]);
    if (same && ok(JSON.parse(views[0]!))) return JSON.parse(views[0]!) as Snap;
    if (performance.now() > until) {
      const distinct = new Set(views).size;
      throw new Error(`streams never settled: ${distinct} different views; first: ${views[0]?.slice(0, 300)}`);
    }
    await sleep(25);
  }
}

const NAMES = ['Ann', 'Bo', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo'];
let room = '';
const people = NAMES.slice(0, PEOPLE).map((n, i) => new Person(n, i));
const pick = (cards: string[]) => cards[Math.floor(Math.random() * cards.length)]!;
const t0 = performance.now();
console.log(`stress: ${PEOPLE} people against ${remote ?? 'a local server'}${remote ? ' (all from this one IP)' : ''}\n`);

await check('a new session code', async () => {
  const r = await post('/api/new', {});
  assert.equal(r.status, 200);
  assert.match(r.body.id, /^\d{6}$/);
  room = r.body.id;
  return `room ${room}`;
});

await check('ten people join at the same moment and everyone sees all ten online', async () => {
  await Promise.all(people.map((p) => p.join()));
  await Promise.all(people.map((p) => p.open()));
  const s = await settle(people, (s) => s.people.length === PEOPLE && s.people.every((p) => p.online));
  assert.deepEqual(new Set(s.people.map((p) => p.name)), new Set(NAMES.slice(0, PEOPLE)));
});

await check('everyone votes at once; how long until all ten screens show it', async () => {
  const seen: number[] = [];
  const t = performance.now();
  const wait = people.map((p) => {
    const s = p.streams[0]!;
    return new Promise<void>((ok) => {
      s.onFrame = (snap, at) => {
        if (snap.people.every((q) => q.voted)) {
          seen.push(at - t);
          s.onFrame = null;
          ok();
        }
      };
    });
  });
  await Promise.all(people.map((p) => p.setVote(pick(['1', '2', '3', '5', '8']))));
  await Promise.race([Promise.all(wait), sleep(5000).then(() => assert.fail('some screens never saw every vote'))]);
  seen.sort((a, b) => a - b);
  return `slowest screen ${seen.at(-1)!.toFixed(0)}ms after the first vote was sent`;
});

await check('votes stay hidden until shown, then everyone sees the same values', async () => {
  for (const p of people) assert.ok(p.view!.people.every((q) => q.vote === null), 'a vote leaked before reveal');
  await people[0]!.act({ type: 'reveal' });
  const s = await settle(people, (s) => s.revealed);
  for (const p of people) assert.equal(s.people.find((q) => q.id === p.id)!.vote, p.vote, `${p.name}'s vote`);
});

await check('people change their minds while the votes are showing, ten times each, all at once', async () => {
  await Promise.all(people.map(async (p) => {
    for (let i = 0; i < 10; i++) {
      await p.setVote(pick(['1', '2', '3', '5', '8', '13', '?']));
      await sleep(Math.random() * 40);
    }
  }));
  const s = await settle(people, (s) => people.every((p) => s.people.find((q) => q.id === p.id)!.vote === p.vote));
  return `final votes ${s.people.map((q) => q.vote).join(' ')}`;
});

await check('three people hit Show/Hide at the same time, repeatedly; screens agree at the end', async () => {
  await Promise.all(people.slice(0, 3).map(async (p) => {
    for (let i = 0; i < 6; i++) await p.act({ type: i % 2 ? 'reveal' : 'hide' });
  }));
  await people[0]!.act({ type: 'hide' });
  await settle(people, (s) => !s.revealed && s.people.every((q) => q.vote === null && q.voted));
});

await check('someone switches to T-shirt sizes while others are mid-vote', async () => {
  const voting = people.slice(1).map((p) => p.setVote('3'));
  await people[0]!.act({ type: 'preset', name: 'tshirt' });
  await Promise.all(voting);
  const s = await settle(people, (s) => s.preset === 'tshirt');
  // A vote that landed after the switch was for a card that no longer exists, so it was refused.
  assert.ok(s.people.every((q) => q.vote === null), 'a hidden vote leaked');
  await people[0]!.act({ type: 'clear' });
  await people[0]!.act({ type: 'preset', name: 'standard' });
  await settle(people, (s) => s.preset === 'standard' && s.people.every((q) => !q.voted));
});

await check('a wifi blip: three people drop and come back within a few seconds, keeping seat and vote', async () => {
  await Promise.all(people.map((p) => p.setVote('5')));
  const blip = people.slice(0, 3);
  await Promise.all(blip.map((p) => p.leave()));
  const others = people.slice(3);
  await settle(others, (s) => s.people.filter((q) => !q.online).length === 3);
  await sleep(2000);
  await Promise.all(blip.map((p) => p.open()));
  const s = await settle(people, (s) => s.people.length === PEOPLE && s.people.every((q) => q.online));
  for (const p of blip) assert.ok(s.people.find((q) => q.id === p.id)!.voted, `${p.name} lost their vote`);
});

await check('everyone reconnects at the same instant (the server restarted its proxy, say)', async () => {
  await Promise.all(people.map(async (p) => {
    await p.leave();
    await p.open();
  }));
  await settle(people, (s) => s.people.length === PEOPLE && s.people.every((q) => q.online && q.voted));
});

await check('one person with the room open in three tabs closes two of them and stays online', async () => {
  const p = people[4]!;
  await p.open();
  await p.open();
  await p.streams[0]!.drop();
  await p.streams[1]!.drop();
  p.streams = p.streams.slice(2);
  await sleep(300);
  const s = await settle(people, (s) => s.people.length === PEOPLE);
  assert.ok(s.people.find((q) => q.id === p.id)!.online, 'went offline with a tab still open');
});

await check('a stream that tries to use another room\'s code is refused', async () => {
  const other = String((Number(room) + 1) % 1_000_000).padStart(6, '0');
  const r = await fetch(`${base}/api/r/${other}/events?token=${people[0]!.token}`);
  assert.equal(r.status, 404);
  await r.body?.cancel();
  const a = await post(`/api/r/${other}/act`, { type: 'clear' }, { token: people[0]!.token, ip: people[0]!.ip });
  assert.equal(a.status, 404);
});

await check('junk requests get 4xx and change nothing', async () => {
  const p = people[0]!;
  const before = JSON.stringify(p.view);
  const junk: [string, Parameters<typeof post>[2], number][] = [
    ['{not json', {}, 400],
    ['[]', {}, 400],
    ['null', {}, 400],
    ['"vote"', {}, 400],
    [JSON.stringify({ type: 'vote', value: 'x'.repeat(3000) }), {}, 400], // over 2KB
    [JSON.stringify({ type: 'vote', value: '5' }), { type: 'text/plain' }, 400],
  ];
  for (const [raw, o, want] of junk) {
    const r = await post(`/api/r/${room}/act`, null, { ...o, raw, token: p.token, ip: p.ip });
    assert.equal(r.status, want, `${raw.slice(0, 30)} gave ${r.status}`);
  }
  // Well-formed but nonsense: accepted as a request, ignored as an action.
  for (const a of [
    { type: 'vote', value: { toString: '5' } }, { type: 'vote', value: 7 }, { type: 'vote', value: '7' },
    { type: 'preset', name: '__proto__' }, { type: 'preset', name: 'constructor' }, { type: 'cards', cards: 'abc' },
    { type: 'cards', cards: [{}, {}] }, { type: 'profile', name: '‮\u0000' }, { type: 'nope' }, { __proto__: { type: 'clear' } },
  ]) {
    const r = await p.act(a);
    assert.equal(r.status, 204);
  }
  const bad = await post(`/api/r/${room}/act`, { type: 'clear' }, { token: 'x'.repeat(500), ip: p.ip });
  assert.equal(bad.status, 404);
  await sleep(200);
  assert.equal(JSON.stringify(p.view), before, 'state changed');
});

await check('a name full of control and direction characters is cleaned for everyone', async () => {
  const p = people[9]!;
  await p.act({ type: 'profile', name: 'Jo‮\u0007\n\tlong'.padEnd(60, 'x') });
  const s = await settle(people, (s) => s.people.find((q) => q.id === p.id)!.name !== 'Jo');
  const name = s.people.find((q) => q.id === p.id)!.name;
  assert.doesNotMatch(name, /[\u0000-\u001f‪-‮]/);
  assert.ok([...name].length <= 24);
  await p.act({ type: 'profile', name: 'Jo' });
});

await check('a story typed fast by two people at once ends up the same on every screen', async () => {
  await Promise.all(people.slice(0, 2).map(async (p, k) => {
    for (let i = 1; i <= 15; i++) await p.act({ type: 'story', text: `${k ? 'B' : 'A'} story ${'x'.repeat(i)}` });
  }));
  const s = await settle(people, () => true);
  assert.match(s.story, /^[AB] story x+$/);
  return `"${s.story.slice(0, 20)}…"`;
});

if (!remote) {
  await check('a stalled tab that stops reading is cut off without slowing the others', async () => {
    // A raw socket that sends the request and then never reads, like a frozen browser tab.
    const p = people[8]!;
    const sock = tcp(Number(new URL(base).port), '127.0.0.1');
    sock.write(`GET /api/r/${room}/events?token=${p.token} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${p.ip}\r\n\r\n`);
    sock.pause();
    // Fill the room with long names so every frame is big, then change the story again and again,
    // rotating who does it so no one address is throttled. The OS buffers a few MB before the server
    // sees any backlog, so push well past that.
    const crowd = Array.from({ length: 25 }, (_, i) => new Person(`Guest ${i} `.padEnd(24, 'g'), 100 + i));
    await Promise.all(crowd.map((c) => c.join()));
    await Promise.all(crowd.map((c) => c.open()));
    let sent = 0;
    const until = performance.now() + 60_000;
    for (let i = 0; sent < 8e6 && performance.now() < until; i++) {
      const actor = [...people, ...crowd][i % 35]!;
      const r = await actor.act({ type: 'story', text: `${i} ${'w'.repeat(130)}` });
      if (r.status === 204) sent += JSON.stringify(people[0]!.view).length + 8;
    }
    // Now wake the tab: it gets what the OS had queued, then finds the stream closed.
    let got = 0;
    const ended = new Promise<boolean>((ok) => {
      sock.on('data', (d: Buffer) => (got += d.length));
      sock.on('end', () => ok(true));
      sock.on('error', () => ok(true));
      setTimeout(() => ok(false), 5000);
    });
    sock.resume();
    const cut = await ended;
    sock.destroy();
    await Promise.all(crowd.map((c) => c.leave()));
    assert.ok(cut && got < sent, `the stalled stream was never dropped (${(sent / 1e6).toFixed(1)}MB sent, ${(got / 1e6).toFixed(1)}MB received)`);
    await settle(people, (s) => s.people.length === PEOPLE && s.story.length > 100, GRACE + 5000);
    return `cut off after ${(got / 1e6).toFixed(1)}MB of ${(sent / 1e6).toFixed(1)}MB; the OS buffered nearly all of that, the server at most 64KB`;
  });

  await check('a client that trickles headers or never finishes its body is timed out', async () => {
    const port = Number(new URL(base).port);
    const slow = tcp(port, '127.0.0.1');
    slow.write('POST /api/new HTTP/1.1\r\nHost: x\r\n');
    const half = tcp(port, '127.0.0.1');
    half.write(`POST /api/r/${room}/act HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"ty`);
    const gone = (s: typeof slow) => new Promise<number>((ok) => {
      const t = performance.now();
      s.on('close', () => ok(performance.now() - t));
      s.on('error', () => {});
      s.resume();
    });
    const [a, b] = await Promise.all([gone(slow), gone(half)]);
    assert.ok(a < 17_000 && b < 17_000, `${a.toFixed(0)}ms, ${b.toFixed(0)}ms`);
    return `closed after ${(a / 1000).toFixed(1)}s and ${(b / 1000).toFixed(1)}s`;
  });

  await check('one address opening 25 streams gets 429 after 20', async () => {
    const p = people[7]!;
    const extra = await Promise.all(Array.from({ length: 25 }, () => p.open()));
    const refused = extra.filter((s) => s.status === 429).length;
    await Promise.all(extra.map((s) => s.drop()));
    p.streams = p.streams.filter((s) => !extra.includes(s));
    assert.ok(refused >= 5, `${refused} refused`);
    return `${refused} refused`;
  });

  await check('a flood of joins from one address is throttled; other people are unaffected', async () => {
    let throttled = 0;
    await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      // Each from a different address in the same IPv6 /64, which one person usually holds.
      const r = await post(`/api/r/${room}/join`, null, { ip: `2001:db8:9:9::${(i + 1).toString(16)}`, raw: JSON.stringify({ name: 'Spam' }) });
      if (r.status === 429) throttled++;
    }));
    assert.ok(throttled >= 60, `only ${throttled} throttled`);
    const r = await people[1]!.act({ type: 'story', text: 'still here' });
    assert.equal(r.status, 204);
    return `${throttled} of 200 throttled; the spam seats expire after ${GRACE / 1000}s`;
  });
} else {
  await check('a spoofed X-Forwarded-For does not dodge the rate limit', async () => {
    let throttled = 0;
    await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const r = await post('/api/new', {}, { ip: `203.0.113.${i % 250}`, raw: '{}' });
      if (r.status === 429) throttled++;
    }));
    assert.ok(throttled > 0, 'never throttled: the server trusts a header the client wrote');
    await sleep(7000); // let the bucket refill before the next checks
    return `${throttled} of 200 throttled`;
  });
}

await check(`someone who closes the lid for longer than ${GRACE / 1000}s leaves the table; their tab takes a new seat when it wakes`, async () => {
  const p = people[2]!;
  const oldId = p.id;
  await p.leave();
  const others = people.filter((q) => q !== p);
  await settle(others, (s) => s.people.length === PEOPLE - 1, GRACE + 8000);
  const r = await p.act({ type: 'vote', value: '5' });
  assert.equal(r.status, 404, 'the old seat still worked');
  await p.join(); // what the page does on a 404
  await p.open();
  assert.notEqual(p.id, oldId);
  await settle(people, (s) => s.people.length === PEOPLE && s.people.every((q) => q.online));
});

await check('when the last person leaves the room is gone; the same code starts fresh', async () => {
  await Promise.all(people.map((p) => p.leave()));
  await sleep(GRACE + 2000);
  const p = people[0]!;
  await p.join();
  await p.open();
  const s = await settle([p], () => true);
  assert.equal(s.people.length, 1, 'old seats survived');
  assert.equal(s.story, '', 'old story survived');
  await p.leave();
});

const health = await fetch(`${base}/health`);
await check('still healthy afterwards', async () => assert.equal(health.status, 200));

stopServer();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed in ${((performance.now() - t0) / 1000).toFixed(0)}s; responses by status: ${JSON.stringify(statuses)}`);
process.exit(failed.length ? 1 : 0);
