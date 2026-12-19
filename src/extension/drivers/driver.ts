import type { BridgeDriver, DriverId } from "./types.ts";
import { Driver as CliDriver } from "./cli/driver.ts";

export function createBridgeDriver(id: DriverId = "cli"): BridgeDriver {
  if (id === "cli") return new CliDriver();
  throw new Error(`Unsupported Antigravity driver: ${String(id)}`);
}
