type HelpSettings = Pick<
    ioBroker.AdapterConfig,
    'autodiscovery' | 'configStates' | 'ESPHomeDashboardEnabled' | 'ESPHomeDashboardDocker'
>;

/**
 * Builds the read-only ioBroker agent help reply for this instance.
 *
 * @param namespace - Full instance name, e.g. esphome.0
 * @param settings - Instance settings that affect device discovery and available states
 */
export function getAdapterHelp(
    namespace: string,
    settings: HelpSettings,
): { help: string; commands: { command: string; write: boolean }[] } {
    const dashboardMode = settings.ESPHomeDashboardDocker ? 'in Docker' : 'in a local Python environment';
    const dashboardHelp = settings.ESPHomeDashboardEnabled
        ? `The integrated ESPHome Dashboard is enabled ${dashboardMode}. Read ${namespace}._ESPHomeDashboard.status for
  its status (starting, running, failed or stopped). While the dashboard is starting or unavailable,
  info.connectedDevices stays empty. Use the device's own info._online state to check its connection.`
        : 'The integrated ESPHome Dashboard is disabled. Device monitoring and control still work through the native API.';

    return {
        commands: [{ command: 'help', write: false }],
        help: `ioBroker.esphome monitors and controls ESPHome devices through the ESPHome native API.

Commands
- Send help to ${namespace} with {} and a callback. It returns { help, commands }, where help is this text and
  commands lists { command, write } entries. Device Manager (dm:*) and the dashboard and YAML management messages
  are used by ioBroker Admin. Use ioBroker states for routine device monitoring and control.

Read-only states
- ${namespace}.info.connection is true while the adapter runs. ${namespace}.info.connectedDevices lists connected
  device names separated by commas, with an IP address used until a name is known.
- Find device objects under ${namespace} using common.name. Device IDs are MAC addresses with colons removed.
  ${namespace}.<device>.info._online is the device's boolean connection status, and info._connectionStatus is its
  detailed status. The device's info channel also contains information reported by its firmware.
- Entity states use ${namespace}.<device>.<type>.<key>.<state>. Look up the entity channel's common.name for the
  name from the firmware. Sensor, BinarySensor and TextSensor report numbers, booleans and text in their state
  datapoints. Read common.unit for sensor units. Wi-Fi signal and uptime depend on the sensors in the firmware.

Writable states (write with ack false)
- Switch.state, Light.state and Fan.state accept booleans for on/off. On supported fans, speedLevel selects a
  numbered speed, direction takes 0 for forward or 1 for reverse, and oscillating takes a boolean.
- Number.state takes a number in the entity's unit and firmware-defined range and step. Select.state takes an
  option string from common.states. Text.state sends a string to the device.
- Light capabilities determine which controls exist. Brightness and color channels use 0–255, colorHEX accepts
  hex RGB such as #ff6600, effect takes an effect name from the firmware, and transitionLength is in milliseconds.
- Cover.position and Cover.tilt use 0–100%, where position 0 is closed and 100 is open. Write true to Cover.stop
  to stop movement. Lock.command takes 0 to unlock, 1 to lock or 2 to open. Read Lock.state for feedback.
- Climate exposes controls such as mode and targetTemperature. Temperatures are in °C. Use the modes supported by
  the firmware and read currentTemperature for the measured temperature. Write true to Button.SET to press a button.
- Date.state takes YYYY-MM-DD, Time.state takes HH:MM:SS and DateTime.state a timestamp in milliseconds.
- Valve.position uses 0–100% and is only writable when the valve supports positions. Write true to Valve.open,
  Valve.close or Valve.stop. Event.eventType is read-only and updated with every event, also with the same type.
- Write true to Update.check to look for an update. Update.install flashes new firmware, ask before using it.
- ${namespace}.info.deviceCleanup deletes offline device objects and their states, including devices that are only
  temporarily offline. ${namespace}.info.clearAutopyCache resets the dashboard's local Python environment.

Instance settings
- mDNS auto-discovery is ${settings.autodiscovery ? 'enabled' : 'disabled'}.
- Show configuration states is ${settings.configStates ? 'enabled' : 'disabled'}. When enabled, an entity's config
  folder can show firmware settings such as number ranges or light effects.
- ${dashboardHelp}

How to act
- Match the device and entity by name and verify the exact state ID and the device's info._online before writing.
- Check common.write, common.type and any unit, range or allowed values in the object metadata. Check the
  firmware configuration for limits that are absent from the metadata.
- After a write, check fresh acknowledged device feedback. Button.SET, Lock.command and Cover.stop can remain
  unacknowledged. Use a separate device state to verify the result when one is available.
`,
    };
}
