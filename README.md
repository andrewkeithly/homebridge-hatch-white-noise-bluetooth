# homebridge-hatch-white-noise-bluetooth

Puts an **original Hatch Rest** (the Bluetooth-only model) in Apple Home, controlled locally over Bluetooth LE. No Hatch account or cloud needed.

Each Rest shows up as one accessory with two controls:

| Home app | Hatch Rest |
| --- | --- |
| **White Noise** on | Plays **White Noise** (always, even if another sound was picked in the Hatch app) |
| **White Noise** slider (fan speed) | **Volume**, 0–100% |
| **Light** on/off | Night light on/off |
| **Light** color wheel | Light color |
| **Light** brightness | Light brightness |

Sound and light are independent: turning off the sound leaves the light on, and vice versa. When both are off, the Rest is powered off.

If you turn White Noise on while the volume is 0, it starts at `defaultVolume` (30%). Moving the slider while it's off starts White Noise at that volume.

Tip: the Home app groups both controls into one tile. To get two tiles, open the accessory → settings → **Show as Separate Tiles**.

> Wi-Fi Hatch models (Rest Mini, Rest+, Rest 2nd Gen, Restore) aren't Bluetooth-controlled; use [homebridge-hatch-white-noise](https://github.com/andrewkeithly/homebridge-hatch-white-noise) for those. The two plugins can run side by side.

## Install (Homebridge Raspberry Pi image)

The Homebridge machine needs Bluetooth and must be within range of the Rest (a few rooms at most).

1. In the Homebridge UI (http://homebridge.local:8581) open the **⋮ menu → Terminal** and run:

   ```bash
   sudo apt-get install -y bluetooth bluez libbluetooth-dev libudev-dev
   ```

   ```bash
   sudo setcap cap_net_raw+eip "$(readlink -f /opt/homebridge/bin/node)"
   ```

   ```bash
   npm --prefix /var/lib/homebridge install https://github.com/andrewkeithly/homebridge-hatch-white-noise-bluetooth/archive/refs/heads/main.tar.gz
   ```

   The `setcap` line lets Homebridge use Bluetooth without running as root. Run it again after any Node.js update. `/opt/homebridge/bin/node` is where the Homebridge Pi image keeps Node; on other setups, use the path the plugin prints in the log if Bluetooth fails to start.

2. Add the platform to your config (**Settings → JSON Config**, inside `"platforms": [ … ]`), or use the plugin's **Settings** button:

   ```json
   {
     "platform": "HatchWhiteNoiseBluetooth",
     "defaultVolume": 30,
     "defaultBrightness": 50
   }
   ```

3. **Close the Hatch app on your phone** (or turn off its Bluetooth): the Rest only accepts one Bluetooth connection at a time.
4. Restart Homebridge. Every Hatch Rest in range is found and added. Check the log for `Found Hatch Rest (f3:53:11:…)`.

To update later, run the `npm` command from step 1 again and restart Homebridge. Don't use the Homebridge UI's update button: this plugin isn't on npm, so the UI can't update it.

> **Not the same as dgreif's `homebridge-hatch-rest-bluetooth`.** That's a different plugin on npm (platform `HatchRestBluetooth`). This one is `homebridge-hatch-white-noise-bluetooth` with platform `HatchWhiteNoiseBluetooth`. If you installed an early copy of this plugin that used dgreif's names, remove it first:
>
> ```bash
> npm --prefix /var/lib/homebridge uninstall homebridge-hatch-rest-bluetooth
> ```
>
> and change `"platform": "HatchRestBluetooth"` to `"platform": "HatchWhiteNoiseBluetooth"` in your config.

## Options

| Option | Default | Notes |
| --- | --- | --- |
| `devices` | all in range | List of `{ "name": "Nursery Rest", "address": "F3:53:11:AA:BB:CC" }` to add only specific Rests and name them. On macOS use the peripheral id printed in the log. |
| `soundAccessoryType` | `fan` | `fan` or `light`. A light gets switched off by "Hey Siri, turn off all the lights", so fan is usually better. |
| `defaultVolume` | `30` | Volume used when White Noise is turned on from 0% |
| `defaultBrightness` | `50` | Brightness used when the light is turned on from 0% |
| `stayConnected` | `true` | Keep the Bluetooth connection open: fastest response. Set to `false` to share the Rest with the Hatch app; Homebridge then connects only to send a change (and to check its state every `pollIntervalSeconds`) and lets go after `idleDisconnectSeconds`. |
| `idleDisconnectSeconds` | `30` | Only with `stayConnected: false` |
| `debug` | `false` | Log every Bluetooth device seen while scanning, to check the Rest is visible and get its address |
| `pollIntervalSeconds` | `30` / `300` | How often to re-read the Rest's state, so changes made with its buttons or the Hatch app show up in Home |

## Troubleshooting

- **No Hatch Rest found**: make sure no phone is connected to it (force-quit the Hatch app), and that it's within range. `bluetoothctl scan on` in the Terminal should list a device starting with `F3:53:11`.
- **`EPERM` / `unauthorized`**: rerun the `setcap` command above, then restart Homebridge.
- **"No Response" in Home**: the plugin couldn't reach the Rest for over two minutes. It keeps retrying on its own; the log shows why.

## How it works

The Rest takes short text commands on Bluetooth characteristic `02240002-5efd-47eb-9c1a-de53f7a2b232` (`SI` power, `SN` sound, `SV` volume, `SC` color + brightness) and reports its state on `02260002-5efd-47eb-9c1a-de53f7a2b232`. White Noise is sound `03`. Protocol details from [pyhatchbabyrest](https://github.com/kjoconnor/pyhatchbabyrest) and [homebridge-hatch-baby-rest](https://github.com/dgreif/homebridge-hatch-baby-rest).

## Development

```bash
npm install --ignore-scripts
```

```bash
npm test
```

The tests run the plugin against a simulated Hatch Rest through HAP-NodeJS, so no Bluetooth hardware is needed.
