# brainMapping

A whiteboard of everything you've saved (X bookmarks, YouTube Watch Later, Pinterest boards including private ones, Arc pinned tabs, Obsidian, and later Notion and Instagram), tied to the projects, learning threads and thoughts it feeds. Claude reads every save and guesses where it belongs. You answer what it actually made you think, and your answer is what makes a spark *sprout*.

Local only: one SQLite file (`data/brain.db`) plus archived images (`data/media/`). Nothing leaves the Mac except the scrapers reading your own accounts in your own browser (Ardia).

```sh
npm run serve                      # board + API on http://127.0.0.1:7461
node src/cli.ts ingest             # Arc + Obsidian + site notes + anything in data/inbox/
node src/cli.ts media              # archive images, find dead links (ghosts)
node src/cli.ts stats
node src/cli.ts queue 60           # unsorted sparks, for a sorting pass
node src/cli.ts apply <pass>       # write a sorting pass back (SORTING.md)
```

Node 26, no dependencies (built-in `node:sqlite`, native TypeScript).

## Sources

| Source | How | Refresh |
|---|---|---|
| Arc | reads `~/Library/Application Support/Arc/StorableSidebar.json` (pinned tabs; Space and folder names kept) | `ingest arc` |
| Obsidian | your vault; `project/` tags → projects, `topic/` → threads, `type/idea` → candidates, links inside notes → sparks tied by you. Job-lead notes skipped. | `ingest obsidian` |
| Site notes | `~/thoughts/solitaryfunc_fyi/todo/*.md` are the canonical project list | `ingest obsidian` |
| X bookmarks | `scripts/x-bookmarks.js` in Ardia on x.com/i/history | see script header |
| YouTube Watch Later | `scripts/youtube-watch-later.js` in Ardia on youtube.com/playlist?list=WL | see script header |
| Pinterest | `scripts/pinterest-boards.js`, resumable, all boards incl. private, plus pins outside any board | see script header |
| Instagram | data download (JSON) → importer, to do | |
| Notion | Notion MCP (needs sign-in), to do | |
| WhatsApp | chat exports (Export chat → Without media), unzipped into one folder each: `node src/cli.ts whatsapp <dir>`. Every message goes into `messages` word for word (pasted passwords and keys are redacted); everyone becomes a `person`; shared links become sparks tied `shared` to who they came up with; a chat where only you write (notes to yourself) comes in already sprouted. `node src/cli.ts chat <name>` prints a chat compactly for a reading pass. | re-export, re-run (idempotent) |

Scrapers write JSON arrays of sparks into `data/inbox/`; `ingest inbox` imports and files them in `data/inbox/done/`.

## The board

- **Gravity:** each spark grows in a sunflower around its strongest tie (projects win over threads). If it's tied elsewhere too, it takes the slots facing those ties. Untied sparks wait in *the drift*, piled by where you saved them.
- **Unsprouted sparks fade, and yellow with age** the longer they sit without a thought from you. Writing a thought brings one back to full colour with a green seed.
- **Ghosts:** a save that's gone at its source (404/410) stays as a dashed outline. The archived copy is all that's left.
- **Lineage:** click anything to light what it's tied to and where that leads. Everything else dims.
- **Where your ideas come from:** per source, how much you saved, how much feeds a project, how much you've thought about.
- **People:** a person is a calling card that cools the longer it's been since you talked. Their panel shows who talks more, who starts conversations, who sends links, what they help with, and what you're bringing them along for. A project's panel lists its people.
- Drag a spark onto a project to tie it. Double-click empty paper to write a thought.

## Boita and other agents

- `API.md`: the local HTTP contract (Boita's Rust/Tauri side).
- `src/mcp.ts`: the same map as an MCP server for any Claude Code session, Boita's boats included. Already set up for this folder in `.mcp.json`; elsewhere: `claude mcp add brainmapping -- node ~/Utilities/brainMapping/src/mcp.ts`.

## The native app (since 9 Dec 2026)

`native/` is a Mac app (Tauri 2, like Boita): Rust owns the SQLite map, the layout and the contact sheets; the window draws the board with WebGL2.

```sh
cd native && pnpm dlx @tauri-apps/cli@2 build --bundles app
open target/release/bundle/macos/brainMapping.app
```

- Same database (`data/brain.db`), same API on `http://127.0.0.1:7461` (served by the app now, for Boita and scripts). The Node CLI (ingest, sorting passes) and the MCP still write to the database; the app notices and redraws.
- `data/atlas/` holds the contact sheets (every thumbnail at 80 px on four 2048 px pages), rebuilt only when thumbnails change.
- Press `p` on the board for frame timing. `BRAIN_DRIVE=<dir>` runs `<dir>/in.js` in the window (for measuring).
- The old web board (`npm run serve`) still works, but don't run it alongside the app: they both want port 7461.

## Embeddings (local)

`uv run scripts/embed.py` embeds every save and node with BAAI/bge-small-en-v1.5 on the CPU (fastembed). Nothing leaves the machine. Vectors are cached in `data/brain.db` (table `embeddings`, keyed by a text hash), so reruns only embed what changed. `uv run scripts/ig-neighbours.py <out.json>` scores Instagram saves against every node and lists their nearest saves elsewhere.
