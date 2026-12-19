import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "../shared/paths.ts";

export const AGY_APP_DATA_DIR = "pi-agy-bridge";

export function resolveGeminiHome(): string {
  return expandHome(process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini"));
}

export function prepareDriverCwd(appDataDir: string = AGY_APP_DATA_DIR): string {
  const cwd = path.resolve(resolveGeminiHome(), appDataDir);
  mkdirSync(cwd, { recursive: true });
  return cwd;
}
