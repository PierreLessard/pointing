// The whole server: static files, a JSON API to join and act, and a Server-Sent Events stream per tab.
// Everything lives in memory. Nothing is written to disk and nothing about rooms is logged.

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { apply, clean, newRoom, snapshot, DECKS, MAX_NAME, MAX_PEOPLE, ROOM_ID } from './room.ts';
import type { Person, Room } from './room.ts';

const LIMITS = {
  rooms: 1000, // rooms at once
  seats: 10_000, // people across all rooms
  streams: 5000, // open event streams
  streamsPerIp: 20,
  body: 2048, // bytes per request
  // Per IP. A whole office or VPN can share one address, so leave room for many people voting at once.
  burst: 120, // requests before throttling...
  perSecond: 20, // ...then this many a second
  buffered: 64 * 1024, // bytes queued for a slow stream before we drop it
};
const GRACE_MS = 20_000; // how long a seat waits for its tab to come back (a reload, a flaky network)
const PING_MS = 25_000;

type Live = Room & { streams: Set<ServerResponse>; queued: boolean };
type Seat = { roomId: string; room: Live; person: Person; streams: number; timer: ReturnType<typeof setTimeout> | null };

const rooms = new Map<string, Live>();
const seats = new Map<string, Seat>(); // by secret token
const streamsByIp = new Map<string, number>();
let openStreams = 0;

// ---- static files: read once, compressed once, served from memory

const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', // a room's URL is its key
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
};

type Asset = { type: string; body: Buffer; br: Buffer; gz: Buffer; etag: string; immutable: boolean };
const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url));
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('base64url').slice(0, 12);
const asset = (body: Buffer, type: string, immutable: boolean): Asset => ({
  type, body, immutable, br: brotliCompressSync(body), gz: gzipSync(body), etag: `"${hash(body)}"`,
});

const FILES: Record<string, string> = {
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'icon.svg': 'image/svg+xml',
};
const ASSETS = new Map<string, Asset>();
for (const [f, type] of Object.entries(FILES)) ASSETS.set(`/${f}`, asset(read(f), type, true));
// The page links each file as /file?v=<hash>, so files can be cached for good and a release still shows at once.
const PAGE = asset(
  Buffer.from(read('index.html').toString('utf8').replace(/\/(app\.js|style\.css|icon\.svg)\b/g, (m) => `${m}?v=${ASSETS.get(m)!.etag.slice(1, 9)}`)),
  'text/html; charset=utf-8',
  false,
);

function serve(req: IncomingMessage, res: ServerResponse, a: Asset) {
  const h: Record<string, string | number> = {
    ...HEADERS, 'Content-Type': a.type, ETag: a.etag, Vary: 'Accept-Encoding',
    'Cache-Control': a.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === a.etag) return void res.writeHead(304, h).end();
  const accept = String(req.headers['accept-encoding'] ?? '');
  const [body, enc] = /\bbr\b/.test(accept) ? [a.br, 'br'] : /\bgzip\b/.test(accept) ? [a.gz, 'gzip'] : [a.body, ''];
  if (enc) h['Content-Encoding'] = enc;
  res.writeHead(200, { ...h, 'Content-Length': body.length }).end(req.method === 'HEAD' ? undefined : body);
}

function json(res: ServerResponse, status: number, data?: object) {
  if (!data) return void res.writeHead(status, { ...HEADERS, 'Cache-Control': 'no-store' }).end();
  const body = JSON.stringify(data);
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
}

// ---- abuse limits

const buckets = new Map<string, { at: number; left: number }>();
function allow(ip: string): boolean {
  const now = Date.now();
  const b = buckets.get(ip) ?? { at: now, left: LIMITS.burst };
  b.left = Math.min(LIMITS.burst, b.left + ((now - b.at) / 1000) * LIMITS.perSecond);
  b.at = now;
  buckets.set(ip, b);
  if (b.left < 1) return false;
  b.left -= 1;
  return true;
}

const TRUST_PROXY = process.env.POINTING_TRUST_PROXY === '1';
function ipOf(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  // The proxy appends the real client address last; anything before it came from the client.
  const ip = TRUST_PROXY && typeof fwd === 'string' ? fwd.split(',').at(-1)!.trim() : (req.socket.remoteAddress ?? '?');
  return limitKey(ip);
}

/** The address limits are counted against. One IPv6 user usually has a whole /64, so that's the unit. */
export function limitKey(ip: string): string {
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.split('%')[0]!.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t].slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return null;
  const length = Number(req.headers['content-length']);
  if (!(length > 0 && length <= LIMITS.body)) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > LIMITS.body) return null;
    chunks.push(c);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---- rooms and seats

/** Sends the room's new state to every open tab, once per tick however many changes came in. */
function changed(room: Live) {
  if (room.queued) return;
  room.queued = true;
  setImmediate(() => {
    room.queued = false;
    const frame = `data: ${JSON.stringify(snapshot(room))}\n\n`;
    for (const s of room.streams) write(s, frame);
  });
}

function write(s: ServerResponse, data: string) {
  if (s.writableLength > LIMITS.buffered) return void s.destroy(); // a stream that stopped reading
  s.write(data);
}

function remove(token: string) {
  const seat = seats.get(token);
  if (!seat) return;
  if (seat.timer) clearTimeout(seat.timer);
  seats.delete(token);
  seat.room.people.delete(token);
  if (seat.room.people.size === 0) {
    for (const s of seat.room.streams) s.end();
    rooms.delete(seat.roomId);
  } else changed(seat.room);
}

function join(id: string, b: Record<string, unknown>): [number, object] {
  const name = clean(b.name, MAX_NAME);
  if (!name) return [400, { error: 'Pick a name.' }];
  let room = rooms.get(id);
  if (!room) {
    if (rooms.size >= LIMITS.rooms) return [503, { error: 'Too many sessions right now. Try again in a bit.' }];
    room = { ...newRoom(), streams: new Set(), queued: false };
    // Whoever starts the session can bring the card preset they used last.
    if (typeof b.preset === 'string' && Object.hasOwn(DECKS, b.preset)) room.cards = [...DECKS[b.preset]!];
    rooms.set(id, room);
  }
  if (room.people.size >= MAX_PEOPLE) return [409, { error: `This session is full (${MAX_PEOPLE} people).` }];
  if (seats.size >= LIMITS.seats) return [503, { error: 'Too busy right now. Try again in a bit.' }];
  const token = randomBytes(18).toString('base64url');
  const person: Person = { id: randomBytes(6).toString('base64url'), name, observer: b.observer === true, vote: null, online: false };
  room.people.set(token, person);
  // The seat is held only while a tab has its stream open, so a join that never connects goes away.
  const seat: Seat = { roomId: id, room, person, streams: 0, timer: setTimeout(() => remove(token), GRACE_MS).unref() };
  seats.set(token, seat);
  changed(room);
  return [200, { token, id: person.id }];
}

function events(req: IncomingMessage, res: ServerResponse, id: string, token: string, ip: string) {
  const seat = seats.get(token);
  // Any status but 200 closes an EventSource for good; the page then takes a new seat.
  if (!seat || seat.roomId !== id) return json(res, 404, { error: 'gone' });
  const fromIp = streamsByIp.get(ip) ?? 0;
  if (fromIp >= LIMITS.streamsPerIp || openStreams >= LIMITS.streams) return json(res, 429, { error: 'Too many tabs open.' });
  streamsByIp.set(ip, fromIp + 1);
  openStreams++;

  res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.write(`retry: 2000\n\ndata: ${JSON.stringify(snapshot(seat.room))}\n\n`);
  seat.room.streams.add(res);
  seat.streams++;
  if (seat.timer) clearTimeout(seat.timer);
  seat.timer = null;
  if (!seat.person.online) {
    seat.person.online = true;
    changed(seat.room);
  }

  res.on('close', () => {
    openStreams--;
    const n = streamsByIp.get(ip)! - 1;
    if (n > 0) streamsByIp.set(ip, n);
    else streamsByIp.delete(ip);
    seat.room.streams.delete(res);
    seat.streams--;
    if (seat.streams === 0 && seats.get(token) === seat) {
      seat.person.online = false;
      changed(seat.room);
      seat.timer = setTimeout(() => remove(token), GRACE_MS).unref();
    }
  });
}

// ---- routes

const PAGE_PATH = new RegExp(`^/r/${ROOM_ID}$`);
const EVENTS_PATH = new RegExp(`^/api/r/(${ROOM_ID})/events$`);
const POST_PATH = new RegExp(`^/api/r/(${ROOM_ID})/(join|act)$`);

/** A 6-digit code no open room is using. */
function freeCode(): string | null {
  for (let i = 0; i < 50; i++) {
    const id = String(randomInt(1_000_000)).padStart(6, '0');
    if (!rooms.has(id)) return id;
  }
  return null;
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  const ip = ipOf(req);

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (path === '/health') return void res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/plain' }).end('ok\n');
    if (path === '/' || PAGE_PATH.test(path)) return serve(req, res, PAGE);
    const a = ASSETS.get(path);
    if (a) return serve(req, res, a);
    const m = EVENTS_PATH.exec(path);
    if (m && req.method === 'GET') return events(req, res, m[1]!, url.searchParams.get('token') ?? '', ip);
    return json(res, 404, { error: 'not found' });
  }

  if (req.method === 'POST' && path === '/api/new') {
    if (!allow(ip)) return json(res, 429, { error: 'Slow down a little.' });
    const id = rooms.size < LIMITS.rooms ? freeCode() : null;
    return id ? json(res, 200, { id }) : json(res, 503, { error: 'Too many sessions right now. Try again in a bit.' });
  }
  const m = req.method === 'POST' ? POST_PATH.exec(path) : null;
  if (!m) return json(res, req.method === 'POST' ? 404 : 405, { error: 'not found' });
  if (!allow(ip)) return json(res, 429, { error: 'Slow down a little.' });
  const b = await readBody(req);
  if (!b) return json(res, 400, { error: 'Bad request.' });
  const id = m[1]!;
  if (m[2] === 'join') {
    const [status, data] = join(id, b);
    return json(res, status, data);
  }
  const token = String(req.headers['x-token'] ?? '');
  const seat = seats.get(token);
  if (!seat || seat.roomId !== id) return json(res, 404, { error: 'gone' });
  if (apply(seat.room, seat.person, b)) changed(seat.room);
  json(res, 204);
}

export function start(port: number, host: string): Server {
  // Check the timeouts below every 5s (Node's default is 30s, which lets a stalled client sit for 40).
  const server = createServer({ connectionsCheckingInterval: 5000 }, (req, res) => {
    route(req, res).catch((e) => {
      if (!req.destroyed) console.error(e); // a client hanging up mid-request isn't our error
      if (!res.headersSent) json(res, 500, { error: 'Something went wrong.' });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000; // receiving the request; an event stream's response can stay open
  server.maxHeadersCount = 50;

  const ping = setInterval(() => {
    for (const room of rooms.values()) for (const s of room.streams) write(s, ': ping\n\n');
    const stale = Date.now() - 60_000;
    for (const [ip, b] of buckets) if (b.at < stale) buckets.delete(ip);
  }, PING_MS);
  server.on('close', () => clearInterval(ping));
  return server.listen(port, host);
}

if (import.meta.main) {
  const host = process.env.POINTING_HOST ?? '127.0.0.1';
  const port = Number(process.env.POINTING_PORT ?? 3000);
  const server = start(port, host);
  server.on('listening', () => console.log(`pointing on http://${host}:${port}`));
  const stop = () => {
    for (const room of rooms.values()) for (const s of room.streams) s.end();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
