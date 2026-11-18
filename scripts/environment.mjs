import { existsSync } from "node:fs";

// Environment overrides .env, which overrides the committed target profile.
if (existsSync(".env")) process.loadEnvFile(".env");
const repoEnv = process.env.NONA_REPO ? `repos/${process.env.NONA_REPO.replace("/", "__")}.env` : "";
if (repoEnv && existsSync(repoEnv)) process.loadEnvFile(repoEnv);
