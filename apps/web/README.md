# @greenroom/web

Greenroom's public site: the front door for builders, with a live demo. It explains what Greenroom is, shows the
architecture, and calls the public API (`apps/api`) from the browser. See
[ADR-004](../../docs/adr/0004-nextjs-hosting.md).

| Page             | What it shows                                                                |
| ---------------- | ---------------------------------------------------------------------------- |
| `/`              | What Greenroom is, a live "coming up" strip, what you can build on it        |
| `/architecture/` | Clickable diagram of every component, live checks against the API, idle cost |
| `/explore/`      | Search and filter the live data (noindex: a demo, not a listings site)       |
| `/event/?id=`    | One event and every source it was found in (noindex)                         |
| `/venue/?slug=`  | One venue and its upcoming shows (noindex)                                   |
| `/coverage/`     | Venues covered and how each site is collected                                |
| `/developers/`   | REST reference with examples; MCP server (coming)                            |
| `/partners/`     | The data-layer pitch and a live embed preview                                |

## How it's built

- Static export (`output: "export"`): plain files on S3 + CloudFront, no server. All data is fetched in the browser.
- Detail pages use query strings because a static export can't generate pages for events that don't exist yet.
- `NEXT_PUBLIC_API_URL` sets the API at build time; it defaults to the live API.
- When Aurora is paused the first call takes ~15 s; the UI says so instead of hiding it.
  If the API answers `503` because the database needs longer, the page asks again, twice at most.

```bash
pnpm --filter @greenroom/web dev     # dev server
pnpm --filter @greenroom/web build   # static site in apps/web/out/
```
