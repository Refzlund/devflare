---
'devflare': patch
---

Email Routing rules and catch-alls whose action is `worker` are now set after Wrangler's upload instead of before it, so the first deploy of a Worker that routes mail to itself is no longer refused before the Worker exists. If Cloudflare still answers `2016: Workers Script Info not found` right after the upload, the route is retried three times a few seconds apart before the deploy fails; any failure says the Worker was uploaded and which route was not set, and a deploy that stops before that step names the routes it left unset. `--dry-run` lists these routes as "after the upload".
