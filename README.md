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

The Homebridge machine needs Bluetooth and must be within range of the Rest. A signal stronger than about −80 dBm connects in seconds; around −90 dBm it still works but takes up to a minute to (re)connect. The plugin logs the signal when it finds the Rest.

Installing takes two places, because the Homebridge web Terminal **can't use `sudo`**: it runs as the `homebridge` system user, which has no password, so `sudo` asks for one that doesn't exist.

1. **Over SSH, as your own Pi login** (the user you set up in Raspberry Pi Imager; turn on SSH there or with `sudo raspi-config` → Interface Options → SSH). From a computer on the same network:

   ```bash
   ssh your-user@homebridge.local
   ```

   Then give Homebridge's Node access to Bluetooth:

   ```bash
   sudo setcap cap_net_raw+eip "$(readlink -f /opt/homebridge/bin/node)"
   ```

   And make sure Bluetooth isn't switched off (it is on some Homebridge images; this is remembered across reboots):

   ```bash
   sudo rfkill unblock bluetooth && sudo hciconfig hci0 up
   ```

   `hciconfig hci0` should now say `UP RUNNING`. Redo the `setcap` line after every Node.js update (including one from the Homebridge UI), because the update replaces the file it marks.

2. **In the Homebridge web Terminal** (http://homebridge.local:8581 → **⋮ menu → Terminal**), install the plugin. No `sudo` needed, and running it here keeps the files owned by the `homebridge` user:

   ```bash
   npm --prefix /var/lib/homebridge install https://github.com/andrewkeithly/homebridge-hatch-white-noise-bluetooth/archive/refs/heads/main.tar.gz
   ```

   Doing this over SSH instead? `npm` isn't on your PATH there and the files must belong to `homebridge`, so run it as: `sudo -u homebridge env PATH=/opt/homebridge/bin:$PATH npm --prefix /var/lib/homebridge install …`

3. Add the platform to your config (**Settings → JSON Config**, inside `"platforms": [ … ]`), or use the plugin's **Settings** button:

   ```json
   {
     "platform": "HatchWhiteNoiseBluetooth",
     "defaultVolume": 30,
     "defaultBrightness": 50
   }
   ```

4. **Close the Hatch app on your phone** (or turn off its Bluetooth): the Rest only accepts one Bluetooth connection at a time.
5. Restart Homebridge. Every Hatch Rest in range is found and added. The log shows `Found <name> (…, signal -NN dBm)` and then `connected in Ns`.

No `apt-get` step is needed: the Homebridge image already includes BlueZ and the build tools the Bluetooth module compiles with.

To update later, run the `npm` command from step 2 again and restart Homebridge. Don't use the Homebridge UI's update button: this plugin isn't on npm, so the UI can't update it.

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
| `devices` | all in range | List of `{ "name": "Nursery Rest", "address": "F4:50:39:AA:BB:CC" }` to add only specific Rests and name them. On macOS use the peripheral id printed in the log. |
| `soundAccessoryType` | `fan` | `fan` or `light`. A light gets switched off by "Hey Siri, turn off all the lights", so fan is usually better. |
| `defaultVolume` | `30` | Volume used when White Noise is turned on from 0% |
| `defaultBrightness` | `50` | Brightness used when the light is turned on from 0% |
| `stayConnected` | `true` | Keep the Bluetooth connection open: fastest response. Set to `false` to share the Rest with the Hatch app; Homebridge then connects only to send a change (and to check its state every `pollIntervalSeconds`) and lets go after `idleDisconnectSeconds`. |
| `idleDisconnectSeconds` | `30` | Only with `stayConnected: false` |
| `debug` | `false` | Log every Bluetooth device seen while scanning, to check the Rest is visible and get its address |
| `pollIntervalSeconds` | `30` / `300` | How often to re-read the Rest's state, so changes made with its buttons or the Hatch app show up in Home |

## Troubleshooting

Commands with `sudo` go over SSH as your own Pi login, not in the web Terminal (see Install).

- **Log says `Bluetooth adapter is off`**, or nothing after `waiting for the adapter`: run `sudo rfkill unblock bluetooth && sudo hciconfig hci0 up`, then restart Homebridge.
- **`EPERM` / `unauthorized`**: rerun the `setcap` command, then restart Homebridge. Needed again after every Node.js update.
- **No Hatch Rest found**: force-quit the Hatch app on your phone (the Rest takes one connection at a time) and check it's within range. Set `"debug": true` to list every Bluetooth device the scan sees; the Rest shows up under the name you gave it in the Hatch app.
- **Slow to connect, or `Link dropped right after connecting`**: the signal is weak. The plugin keeps retrying on its own, but moving the Homebridge machine closer (or using a USB Bluetooth adapter) makes it connect in seconds.
- **"No Response" in Home**: the plugin couldn't reach the Rest for over two minutes. It keeps retrying; the log shows why.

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
