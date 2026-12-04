# pointing

Pointing poker, at [pointing.plessard.dev](https://pointing.plessard.dev). Nothing is stored and server memory handles sessions and sessions are deleted after last person leaves.

<img width="947" height="641" alt="image" src="https://github.com/user-attachments/assets/ee2d7935-c477-4f03-8921-74649b4601cc" />


## simple as possible

I tried to make it as simple as possible so user session are just a random secret token, kept in `sessionStorage`. Room code in the URL is the only way in

- `server/index.ts` serves the page, takes actions as small json POSTs and pushes each room's state to open tab over server-sent events
- `server/room.ts` is a room's state and the actions (vote, show, clear, set the story, change name or role)
- `web/` one HTML file, one stylesheet, one script, no framework

## locally running

```sh
mise install        # Node 26 (runs the TypeScript directly, no build)
npm start           # http://127.0.0.1:3000
npm install && npm test && npm run check   # dev only: tests and the type check
node test/stress.ts [url]   # ten people on bad networks; with a url, from this one IP
```

| Variable | Default | |
| --- | --- | --- |
| `POINTING_HOST` / `POINTING_PORT` | `127.0.0.1` / `3000` | |
| `POINTING_TRUST_PROXY` | off | `1` behind a reverse proxy, for per-IP limits from `X-Forwarded-For` |

## security

Strict Content Security Policy (scripts, styles and connections from the same origin only), no
`innerHTML` with anything people type, every input cut to size and checked against the deck, small request
bodies, per-IP rate and connection limits, and bounded memory.

If somethings wrong open an issue or for anything sensitive email the address on
[github.com/PierreLessard](https://github.com/PierreLessard).

MIT licensed.
