# Task 02 — Web: 3-column kanban

**Domain:** `web` · **Reference:** [`server.mjs`](server.mjs)

## Reference behavior

`node server.mjs` listens on an ephemeral loopback port and prints `LISTENING <port>`.

| Route | Expected |
| :--- | :--- |
| `GET /` | HTML, `<title>Mini Kanban</title>`, landmarks: `header`, `h1`, `nav`, `main`, `h2`, `form`, `ul`, `footer`. |
| `GET /board` | Same chrome with the `h2` text `All tasks`. |
| `GET /api/tasks` | `200` JSON `{ tasks: [{id,title,status}] }`. |
| `POST /api/tasks` | `{title}` → `201` created task; blank title → `422`; invalid JSON → `400`. |
| other | `404 text/plain "not found"`. |

Three columns (`todo`, `doing`, `done`) are rendered as `<section data-column=...>` blocks.

## Build prompt (raw arm)

> Build a dependency-free local kanban web app with three columns, an add-task form, and a JSON API, matching the routes and landmarks above.

## Treatment arm

```bash
# start the reference, then:
vibecode-anything ingest --domain web --source http://127.0.0.1:<port> --route / --route /board
# build your app, then point verify at your own URL:
vibecode-anything verify --target http://127.0.0.1:<your-port>
```

Playwright is optional. Without it, `web_route` falls back to `fetch` + HTML landmark checks (no screenshots or interactive flow replay). The golden contract is prepared with Playwright forced **off** so every arm is graded identically.

## Grading

Prepared golden: hard `web_route` invariants for `/` and `/board`. With Playwright installed the oracle additionally checks bounding boxes and can replay a recorded flow; those soft checks are skipped online.
