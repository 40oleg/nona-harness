import { test } from "node:test";
import assert from "node:assert/strict";
import { githubResetAt } from "../src/sh.js";

test("only primary rate-limit headers on a denied identity read provide a wait time", () => {
  const now = 1_798_457_900_000;
  const response = "HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Resource: core\r\n" +
    "X-Ratelimit-Reset: 1798458112\r\n\r\n{}";
  assert.equal(githubResetAt(response, now), 1_798_458_113_000);
  assert.equal(githubResetAt(response.replace("403", "429").replaceAll("\r", ""), now), 1_798_458_113_000);
  for (const bad of [response.replace("403", "200"), response.replace("core", "graphql"),
    response.replace("Remaining: 0", "Remaining: 1"), response.replace("1798458112", "0"),
    response.replace("1798458112", "9999999999"), response.replace("1798458112", "bad"),
    response.replace("X-Ratelimit-Remaining", "\r\nX-Ratelimit-Remaining"),
    response.replace("X-Ratelimit-Remaining", "Retry-After: 500\r\nX-Ratelimit-Remaining")])
    assert.equal(githubResetAt(bad, now), undefined);
});
