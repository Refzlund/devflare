---
'devflare': patch
---

Email Routing rules and catch-alls whose action is `worker` are now set after Wrangler's upload instead of before it, so the first deploy of a Worker that routes mail to itself no longer fails with `2016: Workers Script Info not found`. If one of those routes fails after a successful upload, the deploy fails and says the Worker was uploaded and which route is missing; `--dry-run` lists them as "after the upload".
