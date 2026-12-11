// This file extends the AdapterConfig type from "@iobroker/types"
// using the actual properties present in io-package.json
// in order to provide typings for adapter.config properties

import type { native } from '../../io-package.json';

type _AdapterConfig = typeof native;

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
    namespace ioBroker {
        // eslint-disable-next-line @typescript-eslint/no-empty-object-type
        interface AdapterConfig extends _AdapterConfig {
            // Do not enter anything here!
        }

        interface NotificationScopes {
            esphome: 'deviceOffline';
        }
    }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
