export const HOST_COMPAT_REGISTRY_SYMBOL = Symbol.for("paseo.prism.hostCompat.v1");

interface LeaseEntry<T = unknown> {
  readonly owners: Set<symbol>;
  value: T;
  unmount: () => void;
}

interface HostCompatRegistry {
  readonly leases: Map<string, LeaseEntry>;
}

export interface LeaseHandle<T = void> {
  readonly key: string;
  readonly token: symbol;
  readonly value: T;
  release(): void;
  isActive(): boolean;
}

export interface LeaseOptions {
  readonly target?: object | null;
  readonly scope?: unknown;
}

function resolveHost(options?: LeaseOptions): Record<symbol, HostCompatRegistry | undefined> {
  if (options?.target && typeof options.target === "object") {
    return options.target as Record<symbol, HostCompatRegistry | undefined>;
  }
  if (options?.scope && typeof options.scope === "object") {
    return options.scope as Record<symbol, HostCompatRegistry | undefined>;
  }
  return globalThis as unknown as Record<symbol, HostCompatRegistry | undefined>;
}

function ensureRegistry(options?: LeaseOptions): HostCompatRegistry {
  const host = resolveHost(options);
  let registry = host[HOST_COMPAT_REGISTRY_SYMBOL];
  if (!registry) {
    registry = { leases: new Map() };
    host[HOST_COMPAT_REGISTRY_SYMBOL] = registry;
  }
  return registry;
}

function peekRegistry(options?: LeaseOptions): HostCompatRegistry | null {
  const host = resolveHost(options);
  return host[HOST_COMPAT_REGISTRY_SYMBOL] ?? null;
}

export function acquireLease<T = void>(
  key: string,
  mount: () => T,
  unmount: (value: T) => void,
  options?: LeaseOptions,
): LeaseHandle<T> {
  const registry = ensureRegistry(options);
  let entry = registry.leases.get(key) as LeaseEntry<T> | undefined;
  if (!entry) {
    const value = mount();
    entry = {
      owners: new Set(),
      value,
      unmount: () => unmount(value),
    };
    registry.leases.set(key, entry as LeaseEntry);
  }

  const token = Symbol(key);
  entry.owners.add(token);
  let released = false;

  return {
    key,
    token,
    value: entry.value,
    isActive() {
      return !released && entry!.owners.has(token);
    },
    release() {
      if (released) return;
      released = true;
      if (!entry!.owners.delete(token)) return;
      if (entry!.owners.size === 0 && registry.leases.get(key) === entry) {
        registry.leases.delete(key);
        entry!.unmount();
        if (registry.leases.size === 0) {
          const host = resolveHost(options);
          if (host[HOST_COMPAT_REGISTRY_SYMBOL] === registry) {
            delete host[HOST_COMPAT_REGISTRY_SYMBOL];
          }
        }
      }
    },
  };
}

export function getLeaseOwnerCount(key: string, options?: LeaseOptions): number {
  const registry = peekRegistry(options);
  return registry?.leases.get(key)?.owners.size ?? 0;
}

export function hasActiveLease(key: string, options?: LeaseOptions): boolean {
  return getLeaseOwnerCount(key, options) > 0;
}

export function peekLeaseValue<T = unknown>(key: string, options?: LeaseOptions): T | undefined {
  const registry = peekRegistry(options);
  return registry?.leases.get(key)?.value as T | undefined;
}
