---
'devflare': patch
---

`devflare deploy --prod --build <path>` no longer reports drift only because the build was made without
`--env`: that is the production target by another name. And the drift message no longer says that
`--force` is needed. It never was; the deploy goes on with the build it was given.
