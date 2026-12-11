type NotificationAdapter = Pick<ioBroker.Adapter, 'clearTimeout' | 'registerNotification'> & {
    config: Pick<ioBroker.AdapterConfig, 'offlineNotifications' | 'offlineNotificationDelay'>;
    log: Pick<ioBroker.Adapter['log'], 'warn'>;
    setTimeout: (callback: () => void, delay: number) => ioBroker.Timeout | undefined;
};

/** Registers an ioBroker notification when a previously online device stays offline. */
export default class OfflineNotifications {
    // Track devices seen online and the timer for each outage. Absence means there is no outage to report.
    private readonly devices = new Map<string, 'online' | ioBroker.Timeout>();
    private stopped = false;

    /** @param adapter Adapter providing tracked timers and access to ioBroker notifications */
    constructor(private readonly adapter: NotificationAdapter) {}

    /**
     * Observe the connection of a known device.
     *
     * @param host Device IP address or host name
     * @param name Device name for the notification
     * @param online Whether the device is reachable over the API
     */
    update(host: string, name: string, online: boolean): void {
        if (this.stopped || this.adapter.config.offlineNotifications !== true) {
            return;
        }

        const previous = this.devices.get(host);
        if (online) {
            if (previous !== 'online') {
                this.forget(host);
                this.devices.set(host, 'online');
            }
        } else if (previous === 'online') {
            const delay = Number(this.adapter.config.offlineNotificationDelay);
            const delaySeconds = Number.isFinite(delay) && delay >= 1 && delay <= 3600 ? delay : 120;
            const timer = this.adapter.setTimeout(() => {
                this.devices.delete(host);
                const message = name === host ? host : `${name} (${host})`;
                void this.adapter.registerNotification('esphome', 'deviceOffline', message).catch(error => {
                    this.adapter.log.warn(
                        `Could not register the offline notification for ${message}: ${String(error)}`,
                    );
                });
            }, delaySeconds * 1000);
            if (timer != null) {
                this.devices.set(host, timer);
            }
        }
    }

    /**
     * Discard a pending alert and connection history when the device is removed or reconfigured.
     *
     * @param host Device IP address or host name
     */
    forget(host: string): void {
        const previous = this.devices.get(host);
        if (previous != null && previous !== 'online') {
            this.adapter.clearTimeout(previous);
        }
        this.devices.delete(host);
    }

    /** Cancel scheduled notifications and stop observing connection changes during unload. */
    stop(): void {
        this.stopped = true;
        for (const host of this.devices.keys()) {
            this.forget(host);
        }
    }
}
