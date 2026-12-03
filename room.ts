// A room's state and the actions people take in it. Pure: no I/O, no timers. server.ts owns the rest.

/** The card sets a room can use. Changing a room's set starts a new round. */
export const DECKS: Record<string, string[]> = {
  standard: ['0', '½', '1', '2', '3', '5', '8', '13', '20', '40', '100', '?', '☕'],
  large: ['1', '3', '5', '8', '13', '20', '30', '40', '?', '☕'],
  tshirt: ['XS', 'S', 'M', 'L', 'XL', 'XXL', '?', '☕'],
};
export const MAX_NAME = 24;
export const MAX_STORY = 140;
export const MAX_PEOPLE = 40;
export const ROOM_ID = '[0-9]{6}';

export type Person = { id: string; name: string; observer: boolean; vote: string | null; online: boolean };
/** People are keyed by their secret token; only `id` is ever sent to other people. */
export type Room = { story: string; revealed: boolean; deck: string; people: Map<string, Person> };

export const newRoom = (): Room => ({ story: '', revealed: false, deck: 'standard', people: new Map() });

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
      const v = a.value === null ? null : typeof a.value === 'string' && DECKS[room.deck]!.includes(a.value) ? a.value : undefined;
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
    case 'deck': {
      if (typeof a.name !== 'string' || !Object.hasOwn(DECKS, a.name) || a.name === room.deck) return false;
      room.deck = a.name;
      room.revealed = false;
      for (const p of room.people.values()) p.vote = null;
      return true;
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
    deck: room.deck,
    cards: DECKS[room.deck]!,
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
