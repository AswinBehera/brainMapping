# brainMapping API (local)

`http://127.0.0.1:7461`. JSON in, JSON out. Bound to localhost only, no auth.

## Shapes

**spark**: `{ id, source, source_id, url, title, text, author, collection, saved_at, kind, summary, reading, question, tags[], status, alive, local_media[], x, y }`
- `status`: `raw` (nobody looked) · `read` (Claude wrote a reading) · `asked` · `sprouted` (you wrote a thought) · `compost`
- `alive: 0` means gone at the source (a ghost); `local_media` files are served at `/media/<file>` (thumbnails at `/media/t/<file>.jpg`)

**node**: `{ id, type, title, body, origin, status, x, y }`. `type`: `project` · `thread` · `thought` · `candidate`. Ids are `<type>:<slug>`, e.g. `project:boita`.

**link**: `{ src, dst, rel, by, confidence, note }`. `rel`: `feeds` · `teaches` · `sparked` · `member` · `grew` · `related`. `by`: `you` | `claude`. Your links can't be overwritten by Claude's.

## Routes

| | | |
|---|---|---|
| GET | `/api/graph` | everything the board draws: nodes, sparks (light), links, `lastEvent` |
| GET | `/api/nodes?type=project` | |
| GET | `/api/nodes/:id` | a node + its sparks (strongest first) + linked nodes. **Boita: "refs for this island".** |
| POST | `/api/nodes` | `{ type, title, body }` |
| PATCH | `/api/nodes/:id` | `{ title, body, type, status, x, y }` (e.g. promote a candidate: `{type:"project"}`) |
| GET | `/api/sparks?status=&source=&node=&q=&limit=` | |
| GET | `/api/sparks/:id` | full spark + links |
| POST | `/api/sparks` | `{ url, title, text, media[], to?, rel? }`: save something from anywhere |
| PATCH | `/api/sparks/:id` | `{ status }`, `{ x, y }`, `{ seen: true }` |
| POST | `/api/thoughts` | `{ text, sparks: [id], to?: nodeId }`: a thought in your words; its sparks sprout |
| POST | `/api/links` | `{ src, dst, rel, note? }` (drawn by you) |
| DELETE | `/api/links` | `{ src, dst, rel? }` |
| GET | `/api/search?q=` | full-text, prefix match |
| GET | `/api/events?since=<id>` | append-only change feed; poll it to stay in sync |

## Boita, concretely

- **An island's references:** when an island (project folder) opens, `GET /api/nodes/project:<slug>` and show its sparks as refs on the sea.
- **Saving from the sea:** a ref pinned in Boita → `POST /api/sparks` with `to: "project:<slug>"`.
- **Cross-examination answers are thoughts:** when you answer a case's question in your own words, `POST /api/thoughts` with the sparks the case used and `to` the project. Your answer then shows on the map as something that sprouted.
- **Scents and creatures** (Boita's planned idea layer): candidates (`GET /api/nodes?type=candidate`) and unsprouted sparks with a `question` are the feed.
- **Staying in sync:** poll `/api/events?since=` (the board does every 5 s).
