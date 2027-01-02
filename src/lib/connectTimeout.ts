import type { EventEmitter } from 'node:events';

/** How long a device may take to accept a connection. It does so within a few seconds, also on weak Wi-Fi */
export const CONNECT_TIMEOUT_MS = 10_000;

/** The timers of the adapter */
interface Timers {
    setTimeout(callback: () => void, ms: number): ioBroker.Timeout | undefined;
    clearTimeout(timer: ioBroker.Timeout | undefined): void;
}

/**
 * Ends an attempt to connect the device does not answer.
 *
 * The API library sets no limit. When nothing at all comes back, as from a device without power behind a router, Linux
 * repeats the request at growing intervals and gives up after more than two minutes, so a device that is back was
 * found up to one and a half minutes later. The library reuses its socket, this covers all later attempts as well.
 *
 * @param socket - Socket of the library (net.Socket)
 * @param host - Address of the device, for the error
 * @param timers - The adapter
 * @param timeoutMs - How long to wait
 */
export function limitConnectTime(
    socket: EventEmitter & { destroy(error?: Error): unknown },
    host: string,
    timers: Timers,
    timeoutMs: number = CONNECT_TIMEOUT_MS,
): void {
    let timer: ioBroker.Timeout | undefined;
    const stop = (): void => {
        timers.clearTimeout(timer);
        timer = undefined;
    };
    socket.on('connectionAttempt', () => {
        stop();
        timer = timers.setTimeout(() => {
            timer = undefined;
            // The same error as when the operating system gives up
            socket.destroy(Object.assign(new Error(`connect ETIMEDOUT ${host}`), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
    });
    socket.on('connect', stop);
    socket.on('close', stop);
}
