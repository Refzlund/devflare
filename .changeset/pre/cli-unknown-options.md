---
'devflare': minor
---

An option a command doesn't know is refused before anything runs, and the exit code is 1. Until now it
was skipped without a word, so `devflare deploy --prod --dryrun` deployed. The message names the option
that was probably meant. It also covers `--env=production`: a value follows its option after a space.

This can stop a script that passes an option devflare never read, such as `devflare dev --env preview`.
Taking the option out changes nothing about what the command did.
