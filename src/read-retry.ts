import { setTimeout as pause } from "node:timers/promises";

// Only callers that can prove the operation is read-only may replay a request.
const transportError = /\bHTTP (?:502|503|504)\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\b|timed out|connection (?:was )?reset|connection was forcibly closed|error connecting to api\.github\.com\b|TLS handshake timeout|i\/o timeout|unexpected EOF/i;

// Windows occasionally fails to start gh during a poll. Match the shell
// wrapper's launch error, not arbitrary UNKNOWN states in GitHub responses.
const launchError = /^gh [^\r\n]+ failed: spawn UNKNOWN$/;

export async function retryRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 2 || !(transportError.test(message) || launchError.test(message))) throw error;
      await pause(attempt === 0 ? 250 : 600);
    }
  }
}
