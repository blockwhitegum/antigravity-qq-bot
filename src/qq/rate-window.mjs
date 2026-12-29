// An observation never spends or clears quota. The next usable slot is
// not necessarily the oldest timestamp when a priority lane has been used.
export function rateWindow(timestamps, nowMs, durationMs, limit) {
  const active = timestamps.filter((t) => nowMs - t < durationMs);
  const used = active.length;
  const remaining = Math.max(0, limit - used);
  const retryAfterMs = used < limit ? 0 : Math.max(0,
    active.sort((a, b) => a - b)[used - limit] + durationMs - nowMs
  );
  return { used, limit, remaining, retryAfterMs };
}
