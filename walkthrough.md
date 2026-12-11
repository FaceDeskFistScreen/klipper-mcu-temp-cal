# klipper-mcu-temp-cal walkthrough

Static GitHub Pages app (no build, no deps) that derives `temperature_mcu` calibration from
klippy.log files. Origin: Snapmaker U1 AT32 toolhead MCUs read inverted with Klipper's stm32f1
constants; hand-calibrated 2026-12-09/10, then automated here.

Files: `calib.js` (pure parser + fit, shared by browser worker and Node), `worker.js`,
`app.js` (UI + canvas chart), `index.html`, `style.css`, `test/`.

## Logic Decisions & Lessons Learned

- The log never contains the raw ADC value, but each session's config dump plus its
  `mcu_temperature … nominal` line give the calibration in effect, so any logged reading
  inverts to ADC exactly (temperature_mcu.py: temp = base + adc*slope; two-point override sets
  slope then base).
- A first version forced the line through the power-on point and fitted warmed-up data, and the
  ~2-3 °C self-heating offset inflated the slope to 4.37 mV/°C. Now the slope always comes from
  warmed-up data with a free offset, and in boot mode the power-on point only sets the offset.
- Toolhead PCBs track chamber air faster than the heavier nozzle block, so on a heat-up ramp e0
  read +2.6 °C high. A ±60 s / 0.5 °C/min drift filter let that through;
  ±180 s / 0.2 °C/min keeps only plateaus.
- Mid-print data skews parked tools (a print log fitted 3.54 mV/°C), so by default only lines
  with every nozzle heater off are used.
- Klipper logs Stats only while something is active (heater target, temp > 50 °C, recent
  motion). An idle cold printer is silent after the first seconds of boot, so warmed-up
  room-temperature data needs a heater target set (bed TARGET=1 trick, unverified on U1 fork).
  The current U1 log alone cannot fit a slope; the hand calibration used Moonraker readings.
- Rotated logs write the config dump before the "Log rollover" line. Splitting sessions on
  that line orphaned the config (4648 Stats lines skipped). Split only if samples exist.
- Old U1 firmware prefixes log lines with `HH:MM:SS.mmm:`, newer firmware with
  `MM-DD HH:MM:SS.mmm:`, and upstream Klipper with nothing.
- Power-on detection uses the host uptime in `Start printer at … (unix uptime)`.
- The Moonraker API on the U1 rounds temperatures to whole degrees, while klippy.log Stats keep
  0.1 °C.
- Browser tests use headless Chrome driven over CDP, with a git-ignored harness page
  (`.testlogs/harness.html`) that feeds files in through a DataTransfer. Screenshots taken with
  `--virtual-time-budget` fire before the worker finishes, so the test script polls the page title instead.
- GitHub Pages project sites live under `/<repo>/`: keep every path relative.
