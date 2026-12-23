export const RETRY_MS = 30 * 60 * 1000;
export function windowFor(current) {
  const start = Math.max(0, current - 2);
  return Array.from({ length: 6 }, (_, i) => start + i);
}
export function forwardQueue(state) {
  const result = [];
  for (const seq of windowFor(state.current).filter(n => n >= state.current)) {
    if (!state.files[seq]) break; // Never skip an unavailable video.
    result.push(state.files[seq].path);
  }
  return result;
}
export function failedAttempt(previous, seq, error, now = Date.now()) {
  return { seq, retries: (previous?.seq === seq ? previous.retries : 0) + 1,
    nextAttempt: now + RETRY_MS, error: String(error) };
}
