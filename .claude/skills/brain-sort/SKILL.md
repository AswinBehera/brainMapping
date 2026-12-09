---
name: brain-sort
description: Sort new saves on Aswin's brainMapping board. Reads unsorted sparks (node src/cli.ts queue), writes Claude's reading for each (kind, one-line summary, what it could be for in his work, a question for him) and ties them to his projects, learning threads and candidate projects, then applies the pass. Use after an ingest, when he says "sort the new saves", "run a sorting pass", or types /brain-sort.
---

# Sorting pass

1. `node src/cli.ts ingest` (and any scrapers whose sources he refreshed), then `node src/cli.ts stats`.
2. Know the map first: `sqlite3 -separator ' | ' data/brain.db "select id, title, substr(body,1,100) from nodes where type in ('project','candidate','thread') order by type"`. Read `~/thoughts/solitaryfunc_fyi/todo/<slug>.md` for any project you're unsure about.
3. `node src/cli.ts queue 150 [--source x]` and read every row. For images (Pinterest, image-only X posts), make contact sheets with `python3 ~/.claude/skills/board-interview/scripts/sheets.py` on `data/media/t/` and look at them. Never guess an image from its alt text alone.
4. Write the pass in the compact format (`src/compact.ts` header) to `data/passes/NN-<source>.txt`:
   `id|kind|P:slug:f:8,T:slug:t:6|one-line summary|question`
   - kinds: technique · reference · tool · concept · quote · person · product · note · watch (pure entertainment)
   - tie to a **project** (`f`) only if you can say what it's for there; a **thread** (`t`) for learning material; a **candidate** (`m`) for clusters nothing owns yet.
   - confidence 1–9 honestly; leave ties empty rather than forcing one.
   - write a `question` only where his answer would change something (a mechanic, a direction). One short question he can answer "yes, and…".
   - new threads/candidates: `node|thread:slug|Title|why` lines at the top. Propose a candidate only when 3+ sparks share an idea no project owns.
5. `node src/cli.ts apply data/passes/NN-<source>.txt` and check `missing: []`.
6. Tell him in a few lines: what came in, new candidates and why, and the 5 questions most worth his answer.

His answers go in through the board (the thought box) or `POST /api/thoughts`, verbatim, never summarised.
