import type { StatusRuntimeClient } from "./status-runtime-context.js";
import type { StatusProviderConfig } from "./types.js";

import {
  loadConfiguredOpenCodeConfig,
  loadConfiguredProviderIds,
} from "./opencode-config-providers.js";

/** Standalone status client used by `status-provider config` previews. */
export function createCliStatusClient(params: { configRootDir: string }): StatusRuntimeClient {
  let configPromise: Promise<Record<string, unknown>> | undefined;
  let providerIdsPromise: Promise<string[]> | undefined;

  return {
    config: {
      get: async () => {
        configPromise ??= loadConfiguredOpenCodeConfig({
          configRootDir: params.configRootDir,
        });
        return {
          data: (await configPromise) as {
            experimental?: { statusProvider?: Partial<StatusProviderConfig> };
            model?: string;
          },
        };
      },
      providers: async () => {
        providerIdsPromise ??= loadConfiguredProviderIds({
          configRootDir: params.configRootDir,
        });
        const ids = await providerIdsPromise;
        return {
          data: {
            providers: ids.map((id) => ({ id })),
          },
        };
      },
    },
  };
}
