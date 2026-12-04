import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { apply, clean, newRoom, snapshot } from '../server/room.ts';
import type { Person } from '../server/room.ts';
import { limitKey, start } from '../server/index.ts';

const person = (over: Partial<Person> = {}): Person => ({ id: 'a', name: 'Ann', observer: false, vote: null, online: true, ...over });

test('clean keeps one short line of text', () => {
  assert.equal(clean('  a\n\tb\u202e c  ', 24), 'a b c');
  assert.equal(clean('x'.repeat(50), 24).length, 24);
  assert.equal(clean('👍🏽👍🏽👍🏽', 2), '👍🏽');
  assert.equal(clean(42, 24), '');
});

test('limits count a whole IPv6 /64 as one address', () => {
  assert.equal(limitKey('203.0.113.7'), '203.0.113.7');
  assert.equal(limitKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(limitKey('2001:db8:aa:1::1'), '2001:db8:aa:1::/64');
  assert.equal(limitKey('2001:0DB8:00aa:0001:ffff:1:2:3'), '2001:db8:aa:1::/64');
  assert.equal(limitKey('2001:db8::5'), '2001:db8:0:0::/64');
  assert.equal(limitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
});

test('votes stay hidden until shown, and clear resets the round', () => {
  const room = newRoom();
  const ann = person();
  room.people.set('t', ann);
  assert.equal(apply(room, ann, { type: 'vote', value: '8' }), true);
  assert.equal(apply(room, ann, { type: 'vote', value: '7' }), false); // not in the deck
  assert.deepEqual(snapshot(room).people[0], { id: 'a', name: 'Ann', observer: false, online: true, voted: true, vote: null });
  apply(room, ann, { type: 'reveal' });
  assert.equal(snapshot(room).people[0]!.vote, '8');
  apply(room, ann, { type: 'clear' });
  assert.equal(room.revealed, false);
  assert.equal(ann.vote, null);
});

test('hide turns the votes face down without clearing them', () => {
  const room = newRoom();
  const ann = person();
  apply(room, ann, { type: 'vote', value: '5' });
  apply(room, ann, { type: 'reveal' });
  assert.equal(apply(room, ann, { type: 'hide' }), true);
  assert.equal(room.revealed, false);
  assert.equal(ann.vote, '5');
});

test('a preset or an edited list replaces the cards and starts a new round', () => {
  const room = newRoom();
  const ann = person();
  room.people.set('t', ann);
  apply(room, ann, { type: 'vote', value: '100' });
  assert.equal(apply(room, ann, { type: 'preset', name: 'tshirt' }), true);
  assert.equal(ann.vote, null);
  assert.equal(apply(room, ann, { type: 'vote', value: '100' }), false); // not a card any more
  assert.equal(apply(room, ann, { type: 'vote', value: 'XL' }), true);
  assert.equal(apply(room, ann, { type: 'preset', name: 'toString' }), false); // only real presets
  assert.equal(snapshot(room).preset, 'tshirt');

  assert.equal(apply(room, ann, { type: 'cards', cards: ['1', '2', '4', '?'] }), true);
  assert.equal(snapshot(room).preset, 'custom');
  assert.equal(apply(room, ann, { type: 'cards', cards: ['1'] }), false); // at least two
  assert.equal(apply(room, ann, { type: 'cards', cards: ['1', '1'] }), false); // distinct
  assert.equal(apply(room, ann, { type: 'cards', cards: ['1', ' '] }), false); // not blank
  assert.equal(apply(room, ann, { type: 'cards', cards: Array.from({ length: 21 }, (_, i) => String(i)) }), false);
  apply(room, ann, { type: 'cards', cards: ['1', 'toolong'] });
  assert.deepEqual(room.cards, ['1', 'tool']); // cut to 4 characters
});

test('observers cannot vote', () => {
  const room = newRoom();
  const bo = person({ observer: true });
  assert.equal(apply(room, bo, { type: 'vote', value: '3' }), false);
  const cy = person({ vote: '5' });
  apply(room, cy, { type: 'profile', name: 'Cy', observer: true });
  assert.equal(cy.vote, null);
});

test('join, stream, vote and reveal over HTTP', async () => {
  const server = start(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: object, token?: string) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Token': token } : {}) }, body: JSON.stringify(body) });

  try {
    const fresh = await (await post('/api/new', {})).json();
    assert.match(fresh.id, /^\d{6}$/);
    assert.equal((await fetch(`${base}/r/abcd1234`)).status, 404); // codes are 6 digits

    const page = await fetch(`${base}/r/482913`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy')!, /script-src 'self'/);
    assert.match(await page.text(), /\/app\.js\?v=/);
    assert.equal((await fetch(`${base}/r/../../etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/server/index.ts`)).status, 404);
    assert.equal((await fetch(`${base}/web/app.js`)).status, 404);

    const ann = await (await post('/api/r/482913/join', { name: 'Ann' })).json();
    const bob = await (await post('/api/r/482913/join', { name: 'Bob' })).json();
    assert.equal((await post('/api/r/482913/join', { name: '   ' })).status, 400);

    const ac = new AbortController();
    const stream = await fetch(`${base}/api/r/482913/events?token=${ann.token}`, { signal: ac.signal });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    const next = async () => {
      for (;;) {
        const { value } = await reader.read();
        const data = value!.split('\n').find((l) => l.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
      }
    };
    assert.equal((await next()).people.length, 2);

    assert.equal((await post('/api/r/482913/act', { type: 'vote', value: '5' }, bob.token)).status, 204);
    let s = await next();
    while (!s.people.find((p: { id: string }) => p.id === bob.id).voted) s = await next();
    assert.equal(s.people.find((p: { id: string }) => p.id === bob.id).vote, null);

    await post('/api/r/482913/act', { type: 'reveal' }, ann.token);
    while (!s.revealed) s = await next();
    assert.equal(s.people.find((p: { id: string }) => p.id === bob.id).vote, '5');

    // a token only works in its own room
    assert.equal((await post('/api/r/111111/act', { type: 'clear' }, ann.token)).status, 404);
    assert.equal((await fetch(`${base}/api/r/482913/events?token=nope`)).status, 404);
    ac.abort();

    // whoever starts a session brings its cards, any valid list; later joiners can't change them that way
    const cat = await (await post('/api/r/222222/join', { name: 'Cat', cards: ['XS', 'S', 'M', 'L', 'XL', 'XXL', '?', '☕'] })).json();
    await post('/api/r/222222/join', { name: 'Dan', cards: ['1', '2'] });
    const ac2 = new AbortController();
    const first = await fetch(`${base}/api/r/222222/events?token=${cat.token}`, { signal: ac2.signal });
    const text = (await first.body!.pipeThrough(new TextDecoderStream()).getReader().read()).value!;
    assert.equal(JSON.parse(text.split('\n').find((l) => l.startsWith('data: '))!.slice(6)).preset, 'tshirt');
    ac2.abort();

    // a custom list works the same; one that isn't a valid deck falls back to the standard cards
    const first3 = async (id: string, cards: unknown) => {
      const t = (await (await post(`/api/r/${id}/join`, { name: 'Eve', cards })).json()).token;
      const ac3 = new AbortController();
      const res = await fetch(`${base}/api/r/${id}/events?token=${t}`, { signal: ac3.signal });
      const body = (await res.body!.pipeThrough(new TextDecoderStream()).getReader().read()).value!;
      ac3.abort();
      return JSON.parse(body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    };
    const custom = await first3('333333', ['1', '2', '4', '?']);
    assert.deepEqual([custom.cards, custom.preset], [['1', '2', '4', '?'], 'custom']);
    assert.equal((await first3('444444', ['1', '1'])).preset, 'standard');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
