import type { ApiKeyAuth, Credential, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import type { AgyUsage } from "../runtime/usage.ts";
import type { BridgeDriver, DriverAuthentication, DriverFailure, DriverId } from "../drivers/types.ts";
import { AuthenticationRequiredError } from "../shared/types.ts";

const year = 365 * 24 * 60 * 60 * 1000;
const prefix = "agy-bridge:";
const syntheticKey = "enabled";

export function createAgyBridgeCredential(driver: DriverId = "cli"): OAuthCredential {
  return { type: "oauth", access: "", refresh: "", expires: Date.now() + year, driver };
}

export function isAgyBridgeEnabled(credential: Credential | undefined, driver?: DriverId): boolean {
  if (credential?.type === "oauth") {
    if (credential.access !== "" || credential.refresh !== "") return false;
    if (credential.driver === undefined) return true;
    // Accept legacy "acp" bridge markers seamlessly on the consolidated "cli" driver.
    if (credential.driver === "acp" && (driver === undefined || driver === "cli")) return true;
    return driver === undefined ? credential.driver === "cli" : credential.driver === driver;
  }
  if (credential?.type === "api_key") {
    return credential.env?.AGY_BRIDGE_ENABLED === "1" || getAgyBridgeAuthEnvironment(credential.key) !== undefined;
  }
  return false;
}

export function getAgyBridgeAuthEnvironment(apiKey?: string): Record<string, string> | undefined {
  if (!apiKey?.startsWith(prefix)) return undefined;
  try {
    if (!decodeURIComponent(apiKey.slice(prefix.length)).trim()) return undefined;
    return { AGY_BRIDGE_ENABLED: "1" };
  } catch {
    return undefined;
  }
}

/** Pi stores consent to use the bridge, not Antigravity CLI's authentication tokens. */
export class AgyAuthentication {
  public status: "authenticated" | "unauthenticated" | "unknown" = "unknown";
  public failure: DriverFailure | undefined;
  public usage: AgyUsage | undefined;
  public usageError: DriverFailure | undefined;
  public readonly method: ApiKeyAuth;
  public readonly oauth: OAuthAuth;
  private detection: Promise<OAuthCredential | undefined> | undefined;
  private detectionCancellation = new AbortController();
  private readonly lifecycle = new AbortController();
  private generation = 0;
  private loggingIn = false;

  private backend: DriverAuthentication;
  private driver: DriverId | undefined;

  constructor(backend: DriverAuthentication, beforeLogin: () => Promise<void>, driver: DriverId = "cli") {
    this.backend = backend;
    this.driver = driver;
    const self = this;
    this.method = {
      name: "Antigravity",
      check: async ({ credential, signal }) => {
        signal.throwIfAborted();
        return isAgyBridgeEnabled(credential, this.driver)
          ? { type: "api_key", source: self.backend.label }
          : undefined;
      },
      resolve: async ({ credential, signal }) => {
        if (!isAgyBridgeEnabled(credential, this.driver) || self.loggingIn) return undefined;
        signal.throwIfAborted();
        self.lifecycle.signal.throwIfAborted();

        return {
          auth: {},
          env: { AGY_BRIDGE_ENABLED: "1" },
          source: self.backend.label,
        };
      },
    };
    this.oauth = {
      name: "Antigravity",
      isSubscription: true,
      refresh: async (credential, signal) => {
        signal.throwIfAborted();
        this.lifecycle.signal.throwIfAborted();
        if (!isAgyBridgeEnabled(credential, this.driver)) throw new Error("Invalid Antigravity CLI bridge credentials");
        return { ...credential, expires: Date.now() + year, driver: this.driver ?? "cli" };
      },
      toAuth: async (credential) => {
        this.lifecycle.signal.throwIfAborted();
        if (this.loggingIn) throw new Error("Antigravity CLI authentication is already in progress");
        if (!isAgyBridgeEnabled(credential, this.driver)) throw new Error("Invalid Antigravity CLI bridge credentials");
        return { apiKey: prefix + encodeURIComponent(syntheticKey) };
      },
      login: async (interaction) => {
        if (this.loggingIn) throw new Error("Antigravity CLI authentication is already in progress");
        this.lifecycle.signal.throwIfAborted();
        this.loggingIn = true;
        const generation = ++this.generation;
        this.detection = undefined;
        this.detectionCancellation.abort(new DOMException("Antigravity CLI status check was replaced by a newer attempt", "AbortError"));
        this.detectionCancellation = new AbortController();
        this.status = "unknown";
        const signal = AbortSignal.any([interaction.signal, this.lifecycle.signal, this.detectionCancellation.signal]);
        try {
          signal.throwIfAborted();
          await beforeLogin();
          signal.throwIfAborted();
          interaction.notify({ type: "progress", message: `Checking ${this.backend.label} authentication status` });
          let capturedUsage: AgyUsage | undefined;
          await this.backend.login(
            { ...interaction, signal } satisfies ProviderAuthInteraction,
            (usage) => { capturedUsage = usage; }
          );
          signal.throwIfAborted();
          if (generation !== this.generation) throw new Error("Antigravity CLI authentication was replaced by a newer attempt");
          this.status = "authenticated";
          this.failure = undefined;
          this.usageError = undefined;
          if (capturedUsage) {
            this.usage = capturedUsage;
          }
          return createAgyBridgeCredential(this.driver);
        } catch (error) {
          if (generation === this.generation) this.recordFailure(error);
          throw error;
        } finally {
          this.loggingIn = false;
        }
      },
    };
  }

  public setBackend(backend: DriverAuthentication, driver: DriverId = "cli"): void {
    ++this.generation;
    this.detectionCancellation.abort(new DOMException("Antigravity authentication backend changed", "AbortError"));
    this.detectionCancellation = new AbortController();
    this.backend = backend;
    this.driver = driver;
    this.status = "unknown";
    this.usage = undefined;
    this.usageError = undefined;
    this.failure = undefined;
    this.detection = undefined;
  }

  public async detect(signal: AbortSignal): Promise<OAuthCredential | undefined> {
    signal.throwIfAborted();
    this.lifecycle.signal.throwIfAborted();
    if (this.loggingIn) throw new Error("Antigravity CLI status check was replaced by a newer attempt");

    if (!this.detection) {
      const detection = this.detectOnce().finally(() => {
        if (this.detection === detection) this.detection = undefined;
      });
      this.detection = detection;
    }

    const detection = this.detection;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      detection.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  public async refreshUsage(signal: AbortSignal, driver: Pick<BridgeDriver, "usage">): Promise<AgyUsage | undefined> {
    signal.throwIfAborted();
    this.lifecycle.signal.throwIfAborted();
    if (this.loggingIn) throw new Error("Antigravity authentication is already in progress");
    const generation = this.generation;
    const current = () => {
      signal.throwIfAborted();
      this.lifecycle.signal.throwIfAborted();
      if (generation !== this.generation || this.loggingIn) throw new Error("Antigravity status check was replaced by a newer attempt");
    };

    let usage: AgyUsage | undefined;
    try {
      usage = await driver.usage(signal);
      current();
      this.usage = usage;
      this.usageError = undefined;
    } catch (error) {
      current();
      this.usage = undefined;
      const required = error instanceof AuthenticationRequiredError;
      this.status = required ? "unauthenticated" : "unknown";
      if (required) this.failure = undefined;
      this.usageError = required ? undefined : {
        time: new Date().toISOString(),
        message: error instanceof Error ? error.message : "Could not check Antigravity usage",
      };
      throw error;
    }

    if (usage) {
      this.status = "authenticated";
      this.failure = undefined;
    } else {
      // Drivers without quota support still need a fresh authentication check.
      await this.detect(signal);
    }
    return this.usage;
  }

  private async detectOnce(): Promise<OAuthCredential | undefined> {
    const generation = this.generation;
    const signal = AbortSignal.any([this.lifecycle.signal, this.detectionCancellation.signal]);
    try {
      signal.throwIfAborted();
      if (this.loggingIn) throw new Error("Antigravity CLI status check was replaced by a newer attempt");
      let capturedUsage: AgyUsage | undefined;
      const authenticated = await this.backend.probe(
        signal,
        (usage) => { capturedUsage = usage; }
      );
      signal.throwIfAborted();
      if (generation !== this.generation || this.loggingIn) throw new Error("Antigravity CLI status check was replaced by a newer attempt");
      this.status = authenticated ? "authenticated" : "unauthenticated";
      this.failure = undefined;
      if (authenticated && capturedUsage) {
        this.usage = capturedUsage;
      }
      return authenticated ? createAgyBridgeCredential(this.driver) : undefined;
    } catch (error) {
      if (generation === this.generation) this.recordFailure(error);
      throw error;
    }
  }

  public close(): void {
    ++this.generation;
    this.status = "unknown";
    this.lifecycle.abort(new Error("Antigravity CLI bridge session has ended"));
  }

  private recordFailure(error: unknown): void {
    this.status = "unknown";
    this.failure = {
      time: new Date().toISOString(),
      message: error instanceof Error ? error.message : "Could not check Antigravity CLI authentication status",
    };
  }
}
