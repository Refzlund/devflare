---
'devflare': patch
---

`devflare build` and `devflare dev` now judge a two-argument `fetch` handler the same whether they
run under Node or Bun. A handler that takes two arguments has to declare its style
(`defineFetchHandler(fn, { style: 'worker' })` or `{ style: 'resolve' }`), and one that does not is
refused at build time, because the worker would fail every request. Under Node, which is what an
installed `devflare` runs on, that check mostly never ran: Node could not import the handler's
module (a bare Windows path, an import without its extension, `cloudflare:workers`), the failed
import was ignored, and the build ended in "Build complete!". Under Bun the same happened to a
module that imports `cloudflare:workers`.

The module is now bundled the way the worker itself is, with stand-ins for `cloudflare:*`, and
checked in a thread of its own. `devflare dev` checks it when it starts, not on every reload. A
build that used to pass can now be refused, but only for a worker whose every request already failed
with this same error.

A module that still cannot be loaded, for example because it uses a binding while it is being
evaluated, does not fail the build. Devflare warns instead, naming the file, the reason and what to
declare.
