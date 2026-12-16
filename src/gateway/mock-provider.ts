import { BrokerError } from "./errors.js";

export interface ProviderRequest {
  readonly messages: readonly { readonly role: "system" | "user"; readonly content: string }[];
  readonly maxResponseBytes: number;
}

export interface ModelProvider {
  readonly id: string;
  complete(request: ProviderRequest, signal?: AbortSignal): Promise<unknown>;
}

const providers = new WeakSet<ModelProvider>();

/** Trusted in-process code. Abort listeners installed by a mock must never throw. */
export function createMockProvider({ id = "mock", respond }: {
  id?: string;
  respond: (request: ProviderRequest, signal?: AbortSignal) => unknown;
}): ModelProvider {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || typeof respond !== "function") {
    throw new BrokerError("provider_not_allowed");
  }
  const provider: ModelProvider = Object.freeze({
    id,
    async complete(request: ProviderRequest, signal?: AbortSignal) {
      return respond(request, signal);
    },
  });
  providers.add(provider);
  return provider;
}

export function isInProcessMockProvider(value: unknown): value is ModelProvider {
  return typeof value === "object" && value !== null && providers.has(value as ModelProvider);
}
