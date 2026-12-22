import { existsSync } from "node:fs";

// Environment overrides .env, which overrides the committed target profile.
if (existsSync(".env")) process.loadEnvFile(".env");
// Only the controller needs a valid repo. Keep logs, status and stop available
// on a broken configuration without ever deriving a path from invalid input.
const repo = process.env.NONA_REPO;
export const repoEnv = repo && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) && !/^\.{1,2}$/.test(repo.split("/")[1])
  ? `repos/${repo.replace("/", "__")}.env` : "";
if (repoEnv && existsSync(repoEnv)) process.loadEnvFile(repoEnv);
