---
'devflare': minor
---

`devflare deploy --secrets-file <path>` puts a Worker's code and its secrets online as one version.
The file is JSON or `.env` format, and the option is Wrangler's own: Devflare checks that the file is
there before it builds or creates anything, then passes the path to `wrangler deploy` or
`wrangler versions upload`. It never opens the file and never prints a value. The option works with
`--prod`, `--preview`, `--preview <name>` and `--percentage`.

The upload adds and replaces secrets and never removes one. A secret the file leaves out, or sets to
`null` in JSON, keeps the value the Worker already had, so deleting a line from the file does not
remove the secret; `wrangler secret delete <NAME> --name <worker>` does. In a `.env` file, a value that contains `#` has to be quoted, because
Wrangler reads the rest as a comment.
