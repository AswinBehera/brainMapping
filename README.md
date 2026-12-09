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

Scrapers write JSON arrays of sparks into `data/inbox/`; `ingest inbox` imports and files them in `data/inbox/done/`.

## The board

- **Gravity:** each spark grows in a sunflower around its strongest tie (projects win over threads). If it's tied elsewhere too, it takes the slots facing those ties. Untied sparks wait in *the drift*, piled by where you saved them.
- **Unsprouted sparks fade, and yellow with age** the longer they sit without a thought from you. Writing a thought brings one back to full colour with a green seed.
- **Ghosts:** a save that's gone at its source (404/410) stays as a dashed outline. The archived copy is all that's left.
- **Lineage:** click anything to light what it's tied to and where that leads. Everything else dims.
- **Where your ideas come from:** per source, how much you saved, how much feeds a project, how much you've thought about.
- Drag a spark onto a project to tie it. Double-click empty paper to write a thought.

## Boita and other agents

- `API.md`: the local HTTP contract (Boita's Rust/Tauri side).
- `src/mcp.ts`: the same map as an MCP server for any Claude Code session, Boita's boats included. Already set up for this folder in `.mcp.json`; elsewhere: `claude mcp add brainmapping -- node ~/Utilities/brainMapping/src/mcp.ts`.
