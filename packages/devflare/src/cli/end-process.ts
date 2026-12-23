/** How long something that was left open may keep the process alive, in milliseconds. */
const PATIENCE_MS = 1000

/**
 * End the devflare process with a code, without cutting off what is just closing.
 *
 * → GOTCHA: not `process.exit()` at once. On Windows, Node 25 aborts when it is told to exit within
 *   about 100 ms after a `fetch` ("Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"), and the
 *   shell sees 127 for a deploy that worked. Left alone, Node ends by itself with nothing left to do.
 *
 * A command that leaves a server or a timer open is still ended, after {@link PATIENCE_MS}.
 *
 * @param code - what the shell gets
 */
export function endProcess(code: number): void {
	process.exitCode = code
	setTimeout(() => process.exit(code), PATIENCE_MS).unref()
}
