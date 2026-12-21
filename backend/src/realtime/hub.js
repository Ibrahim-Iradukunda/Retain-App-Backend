// Live updates over Server-Sent Events. Each open browser tab holds one GET /api/events connection, and
// routes call publish() after a successful write, so screens refresh without the page being reloaded.
// Only the topic is sent, never the data: the frontend fetches the data again with its normal API calls.
// The connections live in this process's memory, which suits a single server instance (as on Render). With more
// than one instance, put this map behind Redis pub/sub so every instance hears every publish.

const PING_MS = 25_000;
const MAX_STREAMS_PER_USER = 10;

/** userId -> Set of open responses */
const streamsByUser = new Map();
/** Responses of signed-in administrators (also present in streamsByUser). */
const adminStreams = new Set();

function write(res, topic) {
  res.write(`data: ${JSON.stringify({ topic })}\n\n`);
}

function remove(userId, res) {
  res.retainPing && clearInterval(res.retainPing);
  adminStreams.delete(res);
  const own = streamsByUser.get(userId);
  own?.delete(res);
  if (own?.size === 0) streamsByUser.delete(userId);
}

export function openStream(req, res) {
  const userId = req.user.id;
  const own = streamsByUser.get(userId) ?? new Set();
  streamsByUser.set(userId, own);
  // Cap open tabs per user so one account cannot hold an unbounded number of connections.
  for (const stale of [...own].slice(0, Math.max(0, own.size - MAX_STREAMS_PER_USER + 1))) {
    remove(userId, stale);
    stale.end();
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Ask proxies not to buffer the stream.
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  res.write("retry: 5000\n: connected\n\n");

  own.add(res);
  if (req.user.role === "admin") adminStreams.add(res);
  // A comment line every 25 seconds keeps proxies from closing an idle connection.
  res.retainPing = setInterval(() => res.write(": ping\n\n"), PING_MS);
  req.on("close", () => remove(userId, res));
}

/**
 * Tell open screens that data changed.
 * - userId: that user's own tabs hear about it.
 * - admins: every administrator's tabs hear about it (the default, because the admin portal shows
 *   platform-wide numbers that change with every user's data).
 * - everyone: every open tab hears about it.
 * @param {"expenses"|"budgets"|"categories"|"users"|"password-resets"} topic
 * @param {{ userId?: string, admins?: boolean, everyone?: boolean }} audience
 */
export function publish(topic, { userId, admins = true, everyone = false } = {}) {
  const targets = new Set();
  if (everyone) {
    for (const own of streamsByUser.values()) for (const res of own) targets.add(res);
  } else {
    if (userId) for (const res of streamsByUser.get(String(userId)) ?? []) targets.add(res);
    if (admins) for (const res of adminStreams) targets.add(res);
  }
  for (const res of targets) write(res, topic);
}

/** Close a user's open streams, e.g. after their password was reset or the account was deleted. */
export function disconnectUser(userId) {
  const id = String(userId);
  for (const res of [...(streamsByUser.get(id) ?? [])]) {
    remove(id, res);
    res.end();
  }
}

export function connectedClientCount() {
  let count = 0;
  for (const own of streamsByUser.values()) count += own.size;
  return count;
}
