import { expect } from 'chai';
import { native } from '../../io-package.json';
import OfflineNotifications from './offlineNotifications';

describe('offline notifications', () => {
    const host = '192.0.2.10';
    const name = 'Kitchen';
    const config = { ...native };
    const timers = new Map<ioBroker.Timeout, { callback: () => void; delay: number }>();
    const sent: string[][] = [];
    let nextTimer: number;
    let notifications: OfflineNotifications;

    function runTimers(): void {
        for (const [timer, { callback }] of timers) {
            timers.delete(timer);
            callback();
        }
    }

    beforeEach(() => {
        timers.clear();
        sent.length = 0;
        nextTimer = 0;
        Object.assign(config, native);
        notifications = new OfflineNotifications({
            config,
            log: { warn() {} },
            setTimeout(callback: () => void, delay: number): ioBroker.Timeout {
                const timer = ++nextTimer as ioBroker.Timeout;
                timers.set(timer, { callback, delay });
                return timer;
            },
            clearTimeout(timer): void {
                if (timer != null) {
                    timers.delete(timer);
                }
            },
            registerNotification(scope, category, message): Promise<void> {
                sent.push([String(scope), category ?? '', message]);
                return Promise.resolve();
            },
        });
    });

    it('is off by default and ignores devices already offline at startup', () => {
        notifications.update(host, name, true);
        notifications.update(host, name, false);
        expect(timers.size).to.equal(0);

        config.offlineNotifications = true;
        notifications.update(host, name, false);
        expect(timers.size).to.equal(0);
    });

    it('waits the configured delay and sends one notification per outage', () => {
        config.offlineNotifications = true;
        config.offlineNotificationDelay = 30;
        notifications.update(host, name, true);
        notifications.update(host, name, false);
        const [timer] = timers.keys();
        notifications.update(host, name, false);

        expect([...timers.keys()]).to.deep.equal([timer]);
        expect(timers.get(timer)?.delay).to.equal(30_000);
        expect(sent).to.have.length(0);

        runTimers();
        notifications.update(host, name, false);
        runTimers();
        expect(sent).to.deep.equal([['esphome', 'deviceOffline', 'Kitchen (192.0.2.10)']]);

        notifications.update(host, name, true);
        notifications.update(host, name, false);
        runTimers();
        expect(sent).to.have.length(2);
    });

    it('cancels brief outages, device removals and shutdown', () => {
        config.offlineNotifications = true;
        notifications.update(host, name, true);
        notifications.update(host, name, false);
        expect([...timers.values()].map(timer => timer.delay)).to.deep.equal([120_000]);
        notifications.update(host, name, true);
        runTimers();

        notifications.update(host, name, false);
        notifications.forget(host);
        notifications.update(host, name, false);
        expect(timers.size).to.equal(0);

        notifications.update(host, name, true);
        notifications.update(host, name, false);
        notifications.stop();
        notifications.update(host, name, true);
        notifications.update(host, name, false);
        runTimers();
        expect(sent).to.have.length(0);
    });
});
