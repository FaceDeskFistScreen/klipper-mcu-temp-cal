# Klipper MCU temperature calibration

A static web page that calibrates Klipper `temperature_mcu` sensors from `klippy.log` files.
Drop in your logs and it gives you `sensor_temperature1/2` and `sensor_adc1/2` for each MCU.
It all runs in your browser, and the logs are never uploaded.

Built for the Snapmaker U1, whose Artery AT32 toolhead MCUs are compiled as `stm32f1`.
Klipper's STM32F1 constants make those sensors read backwards (cold boards show 55-70 °C,
hot ones 15-25 °C). It works for any Klipper MCU whose board also carries a thermistor.

## How it works

1. Every time Klipper starts, it writes its full config and an
   `mcu_temperature '<mcu>' nominal base=… slope=…` line into the log. With those, the page turns
   each logged reading back into the raw ADC value, whatever calibration was active at the time.
2. The cold point comes from a power-on. The first Stats lines after one (host uptime under
   3 minutes) are taken while every board is still at room temperature, and room temperature is
   the average of the unheated sensors that agree with each other.
3. The slope comes from warmed-up data. Each MCU is paired with the thermistor on its own board,
   which for a toolhead is its nozzle. A line counts only when that heater has been off for
   30 minutes, every nozzle heater is off, the reference is drifting less than 0.2 °C/min, and the
   printer has been on for 20 minutes. Those lines are averaged into 1 °C bins and fitted by least
   squares.
4. With less than 20 °C of usable span there isn't enough to fit, so the slope falls back to
   3.97 mV/°C (rising). That figure was measured on four U1 AT32F415 toolhead boards, which agreed
   within ±1 %. The page tells you when it uses it.

### Cold point modes

- Power-on snapshot, the default, takes the boot reading as room temperature, so the result is
  the chip's own temperature. A warm chip reads 2-3 °C above the air around it because of
  self-heating.
- Warmed-up readings fits only the warmed-up data, so readings land close to the reference
  thermistor. It needs warmed-up data near room temperature (step 3 below).

## Collecting good data

1. Add a `[temperature_sensor <name>]` with `sensor_type: temperature_mcu` and `sensor_mcu: <mcu>`
   for each MCU (no calibration lines yet), and restart.
2. Leave the printer off for 4+ hours, then power it on.
3. Klipper writes Stats lines only while something is active. To log the idle warm-up, set a
   heater to a target it already exceeds, e.g. `SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=1`,
   for 30 minutes. (Based on upstream Klipper's statistics code; not yet confirmed on every fork.)
4. Heat the enclosure with the nozzle heaters off and hold it until temperatures level off
   for 20+ minutes. Keep chamber-heater targets reachable: Klipper's `verify_heater` shuts the
   printer down if a heater stalls below its target.
5. Download `klippy.log` and its rotated copies from Fluidd or Mainsail and drop them in.

## Measured on a Snapmaker U1 (four AT32F415 toolhead boards)

| Board | Offset vs average | Slope |
|---|---|---|
| e0 | +6.1 °C | 3.94 mV/°C |
| e1 | +2.0 °C | 4.00 mV/°C |
| e2 | -0.4 °C | 3.94 mV/°C |
| e3 | -7.8 °C | 4.01 mV/°C |

The slopes agree closely while the offsets don't, so one cold power-on per printer (to measure
its offset) is enough for a good result.
These numbers come from one printer on one firmware build. The ADC sampling time on AT32
builds may affect the slope (unverified), so treat 3.97 mV/°C as firmware-specific until
others confirm it.

## Development

There's no build step and there are no dependencies. `calib.js` is the parser and fit, with no DOM or Node APIs;
the page runs it in a Web Worker.

```sh
python3 -m http.server 8000         # then open http://localhost:8000/
node --test test/*.test.mjs         # synthetic log with a known chip
node test/run.mjs klippy.log ...    # analyze real logs from the command line
```

GitHub Pages: Settings → Pages → Deploy from a branch → `main` / root.
All paths are relative, so it works under `/<repo>/`.

## License

MIT
