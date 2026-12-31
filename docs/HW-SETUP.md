# Hardware health setup — Network Topology for Zabbix

How the module shows the **physical health** of a device — **temperature**,
**supply voltage** and **fans** — straight on the map, from the standard
`ENTITY-SENSOR-MIB`, and the one template you add to make it work.

*[← Documentation index](README.md)*

**🇬🇧 English**

> This is opt-in and additive. Without the template below nothing changes; a
> device that serves no sensors never gets a badge. Hardware health is a
> **separate channel** — it does **not** recolour a node's problem severity.

---

## What it shows

Once a device serves its sensor table, the module adds three things — and only
when something is actually wrong:

- a **warning triangle** in the bottom-left corner of the node (amber for a
  warning, red for a fault),
- a **Hardware health** section in the host detail panel, one row per sensor with
  its reading, coloured by state,
- a **Hardware faults** KPI counting the nodes in warn/crit.

A healthy device shows **nothing** — no badge, no KPI noise. That is the point:
the map stays quiet until a power supply, a fan or a temperature actually calls
for attention.

## How a sensor is judged

The device's own view comes first, a numeric threshold only where it is
vendor-independent:

- **operStatus is the core.** `entPhySensorOperStatus = nonoperational(3)` reads
  as **critical** for *any* sensor type — the device itself says this sensor is
  broken. This is where a dead power supply or a stopped fan lands, cross-vendor,
  with no threshold to tune. `unavailable(2)` reads as **unknown** — the sensor is
  present but has no value; the module does **not** claim it healthy and does
  **not** raise an alarm (the same honesty as a ghost node: "nothing known" is not
  "normal").
- **Temperature gets a threshold.** A `celsius(8)` sensor at or above
  `{$NT.HW.TEMP.CRIT}` reads critical, at or above `{$NT.HW.TEMP.WARN}` warning.
  Celsius is the only reading with a vendor-independent threshold; **voltage, fans
  and power rely on operStatus only** — there is no cross-vendor "good" voltage or
  fan speed to compare against.
- **The device state is the worst of its sensors.**

The grading lives in `HwSensorParser` (pure, unit-tested); the Celsius thresholds
are resolved per host with the precedence global < template < host.

## What it needs from the device

The standard `ENTITY-SENSOR-MIB` (RFC 3433) sensor table, plus the entity
description for the sensor names:

| Column | OID | Meaning |
|---|---|---|
| `entPhySensorType` | `1.3.6.1.2.1.99.1.1.1.1` | temperature / voltage / rpm … |
| `entPhySensorScale` | `1.3.6.1.2.1.99.1.1.1.2` | scales the raw value |
| `entPhySensorPrecision` | `1.3.6.1.2.1.99.1.1.1.3` | decimal places |
| `entPhySensorValue` | `1.3.6.1.2.1.99.1.1.1.4` | the raw reading |
| `entPhySensorOperStatus` | `1.3.6.1.2.1.99.1.1.1.5` | ok / unavailable / nonoperational |
| `entPhysicalDescr` | `1.3.6.1.2.1.47.1.1.1.1.2` | the sensor name |

Many switches, routers and PDUs expose fans and power supplies here already, in
which case a failure shows up with no extra configuration.

## Thresholds (optional)

Temperature grading uses host/template macros, with sane defaults:

| Macro | Default | Meaning |
|---|---|---|
| `{$NT.HW.TEMP.WARN}` | `60` | temperature warning (°C); blank disables the level |
| `{$NT.HW.TEMP.CRIT}` | `75` | temperature critical (°C); blank disables the level |

Set them on the host or a template to match the device's datasheet. operStatus
faults need no macro.

## The template

Import **`templates/nt_hw_snmp.yaml`** (*NT Hardware Health by SNMP*) and link it
to any device that serves the `ENTITY-SENSOR-MIB`, next to its SNMP interface
template. It adds:

- `nt.hw.walk` — one bulk SNMP walk over the sensor table and the descriptions,
- the macros above.

Polling interval is `{$NT.HW.INTERVAL}` (default 5m — temperature and fan readings
move on the scale of minutes).

## MikroTik (RouterOS)

MikroTik does **not** serve the standard `ENTITY-SENSOR-MIB` — its health lives
in the **MIKROTIK-MIB** health branch (`1.3.6.1.4.1.14988.1.1.3`) instead. For
MikroTik devices, link **`templates/nt_hw_mikrotik_snmp.yaml`** (*NT Hardware
Health by SNMP (MikroTik)*) rather than the standard one. It feeds the **same**
hardware-health channel — same triangle, same panel section, same KPI, same
`{$NT.HW.TEMP.*}` thresholds — from the MikroTik scalars:

| Reading | OID (prefix `…14988.1.1.3`) | Handling |
|---|---|---|
| Temperature / CPU / board | `.5` `.6` `.7` `.10` `.11` | deci-°C ÷10, graded against `{$NT.HW.TEMP.*}` |
| Voltage (core / 3.3 / 5 / 12 / general) | `.1`–`.4` `.8` | decivolts ÷10, shown only |
| Fan speed | `.17` `.18` | rpm, shown only |
| Power-supply state | `.15` `.16` | **1 = ok, 0/2 = fault (critical)** |

RouterOS 7 also fills the **`mtxrGaugeTable`** (`.100.1.*`): named sensors
(`cpu-temperature`, `sfp-temperature`, `phy-temperature`, `board-temperature`,
`fan1-speed`, `fan-state`) each carrying an explicit unit — `celsius(1)`,
`rpm(2)`, `dV(3)`, `dA(4)`, `dW(5)`, `status(6)`. **When the table is populated it
wins** for temperature/voltage/fan — richer and better labelled — and the scalar
counterparts above are skipped so a reading never appears twice. If the table is
empty (older RouterOS, entry boards), the parser falls back to the scalars.

Two caveats:

- **Scaling differs between the two sources.** The scalar temperature is
  deci-degrees (÷10); the table reports whole degrees. Both end up in °C before
  grading. The table's `dV`/`dA`/`dW` are ÷10.
- **`status(6)` rows are shown, never graded.** Their meaning is undocumented, and
  a healthy CRS310 reports `fan-state = 0` — so `0` is a valid running value and a
  naive "0 = fault" rule would raise false alarms. The reliable fault signal stays
  the documented scalar power-supply state (`.15`/`.16`), which is always read even
  when the table is present.

The power-supply state is the reliable fault signal (a dead PSU). Voltage, current,
power and fan speed are shown without a threshold. **Do not link both templates to
one host.**

## Scope

This covers the **standard** `ENTITY-SENSOR-MIB` and the **MikroTik** health MIB.
A power supply reported through another **vendor FRU MIB** (Cisco
`CISCO-ENTITY-FRU-CONTROL-MIB`, HP `CPQHLTH`) is a planned follow-up — it is
vendor-fragmented and needs real hardware per vendor to accept, so it is
deliberately out of scope for now.

## Verify

```
snmpwalk -v2c -c <community> <device> 1.3.6.1.2.1.99.1.1.1.5
```

Each answer is a sensor's operational status (`ok(1)`, `unavailable(2)`,
`nonoperational(3)`). If the walk is empty the device serves no
`ENTITY-SENSOR-MIB` sensors and this template does not apply.

A simulated device for the `tools/devnet` stack is included as
`tools/devnet/geraete/lab-hw-sensors-01.snmprec` (an ok inlet temperature, a warm
CPU, a dead PSU fan and a healthy 3V3 rail).
