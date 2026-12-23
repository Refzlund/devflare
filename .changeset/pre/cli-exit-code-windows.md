---
'devflare': patch
---

On Windows with Node 25, a command that had worked could end with "Assertion failed:
!(handle->flags & UV_HANDLE_CLOSING)" and exit code 127, because Node aborts when a program tells it to
exit right after a request. devflare now lets Node end by itself and keeps the command's own exit code. A
command that leaves something open is still ended, after a second.

Wrangler can end that way too. `devflare deploy` called such a deploy failed although it was live. It now
believes what Wrangler wrote down: a recorded upload without a recorded failure counts, with a warning.
A failed deploy also says why Wrangler failed, or which code it ended with.
