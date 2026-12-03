// A room's state and the actions people take in it. Pure: no I/O, no timers. server.ts owns the rest.

/** Presets for a room's cards. The room keeps its own list, which people can edit card by card. */
export const DECKS: Record<string, string[]> = {
  standard: ['0', '½', '1', '2', '3', '5', '8', '13', '20', '40', '100', '?', '☕'],
  large: ['1', '3', '5', '8', '13', '20', '30', '40', '?', '☕'],
  tshirt: ['XS', 'S', 'M', 'L', 'XL', 'XXL', '?', '☕'],
};
export const MAX_NAME = 24;
export const MAX_STORY = 140;
export const MAX_PEOPLE = 40;
export const MAX_CARDS = 20;
export const MAX_CARD = 4; // characters on one card
export const ROOM_ID = '[0-9]{6}';

export type Person = { id: string; name: string; observer: boolean; vote: string | null; online: boolean };
/** People are keyed by their secret token; only `id` is ever sent to other people. */
export type Room = { story: string; revealed: boolean; cards: string[]; people: Map<string, Person> };

export const newRoom = (): Room => ({ story: '', revealed: false, cards: [...DECKS.standard!], people: new Map() });

/** A list of cards people can use: 2 to MAX_CARDS short, distinct labels. Null if it isn't one. */
export function cleanCards(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > MAX_CARDS) return null;
  const cards = v.map((c) => clean(c, MAX_CARD));
  return cards.every(Boolean) && new Set(cards).size === cards.length ? cards : null;
}

/** New cards start a new round: votes for the old ones mean nothing. */
function setCards(room: Room, cards: string[]): boolean {
  if (cards.join('\n') === room.cards.join('\n')) return false;
  room.cards = cards;
  room.revealed = false;
  for (const p of room.people.values()) p.vote = null;
  return true;
}

/** One line of plain text: control characters and line breaks become spaces, cut to `max` characters. */
export function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const flat = v.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...flat].slice(0, max).join('').trim();
}

/** Applies one action from `person`. Returns whether anything changed. */
export function apply(room: Room, person: Person, a: Record<string, unknown>): boolean {
  switch (a.type) {
    case 'vote': {
      const v = a.value === null ? null : typeof a.value === 'string' && room.cards.includes(a.value) ? a.value : undefined;
      if (v === undefined || person.observer || person.vote === v) return false;
      person.vote = v;
      return true;
    }
    case 'reveal':
      if (room.revealed) return false;
      room.revealed = true;
      return true;
    case 'hide':
      if (!room.revealed) return false;
      room.revealed = false;
      return true;
    case 'clear':
      room.revealed = false;
      for (const p of room.people.values()) p.vote = null;
      return true;
    case 'preset':
      return typeof a.name === 'string' && Object.hasOwn(DECKS, a.name) && setCards(room, [...DECKS[a.name]!]);
    case 'cards': {
      const cards = cleanCards(a.cards);
      return cards !== null && setCards(room, cards);
    }
    case 'story': {
      const story = clean(a.text, MAX_STORY);
      if (story === room.story) return false;
      room.story = story;
      return true;
    }
    case 'profile': {
      const name = clean(a.name, MAX_NAME);
      if (!name) return false;
      person.name = name;
      person.observer = a.observer === true;
      if (person.observer) person.vote = null;
      return true;
    }
  }
  return false;
}

/** What everyone in the room sees. Votes stay hidden (only "voted") while they're face down. */
export function snapshot(room: Room) {
  return {
    story: room.story,
    revealed: room.revealed,
    cards: room.cards,
    preset: Object.keys(DECKS).find((k) => DECKS[k]!.join('\n') === room.cards.join('\n')) ?? 'custom',
    people: [...room.people.values()].map((p) => ({
      id: p.id,
      name: p.name,
      observer: p.observer,
      online: p.online,
      voted: p.vote !== null,
      vote: room.revealed ? p.vote : null,
    })),
  };
}
