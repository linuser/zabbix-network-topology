# Optical (SFP DDM) setup — Network Topology for Zabbix

How the module shows **SFP/SFP+ optical diagnostics** (DDM/DOM) on the switch
faceplate — the **receive** and **transmit** power and the **module temperature**
of each optical port — and the one template you add to make it work.

*[← Documentation index](README.md)*

**🇬🇧 English**

> This is opt-in and additive. Without the template below the faceplate draws the
> SFP cages exactly as before; it just shows no optical readout on them.

---

## What it shows

On the faceplate (host detail panel and the NT Faceplate widget), an SFP port
that holds a module gains two tooltip lines:

- **Optical:** *Rx −3.70 dBm, Tx −2.50 dBm* — the receive and transmit power.
- **SFP temp:** *41 C* — the transceiver temperature.

An **empty cage** shows nothing extra: MikroTik reports the optical row with zero
values whether or not a module is seated, and the module treats an all-zero
reading (no temperature, no power) as "no module".

A seated module can also get a **status dot** on its cage (amber = warning, red =
critical) when a reading crosses a threshold **you** set — see *Colouring by
threshold* below. Without those macros nothing is coloured: SFP levels are
optic-type specific, so a guessed default would flag healthy modules wrongly.

## What it needs from the switch

This first template is **MikroTik-specific** (RouterOS). It reads the
`mtxrOptical` table from the MIKROTIK-MIB (`1.3.6.1.4.1.14988.1.1.19.1.1`),
indexed by `ifIndex`:

| Column | OID suffix | Unit |
|---|---|---|
| `mtxrOpticalTemperature` | `.6` | °C |
| `mtxrOpticalTxPower` | `.9` | 0.001 dBm → dBm |
| `mtxrOpticalRxPower` | `.10` | 0.001 dBm → dBm |

Only SFP-capable interfaces appear in `mtxrOptical`, so discovery yields exactly
the optical cages — no RJ45 noise.

Other vendors expose optical DDM elsewhere (the standard `ENTITY-SENSOR-MIB`
`entPhySensorValue`, and per-vendor MIBs), and the sensor-to-port mapping differs
by vendor. A cross-vendor template is a later step; this template covers MikroTik.

## Colouring by threshold (optional)

A seated SFP can carry a small **status dot** at the top-left of its cage, and the
breached limit in the port tooltip, when a reading leaves an operator-set band:

- **amber** — a warning threshold is crossed,
- **red** — a critical threshold is crossed.

The thresholds are host/template macros; **set none and nothing is coloured** (the
readout still shows). RX/TX are in dBm, temperature in °C:

| Macro | Meaning |
|---|---|
| `{$NT.OPTICAL.RX.WARN.LOW}` / `.WARN.HIGH` | RX power warning band (dBm) |
| `{$NT.OPTICAL.RX.CRIT.LOW}` / `.CRIT.HIGH` | RX power critical band (dBm) |
| `{$NT.OPTICAL.TX.WARN.LOW}` / `.WARN.HIGH` | TX power warning band (dBm) |
| `{$NT.OPTICAL.TX.CRIT.LOW}` / `.CRIT.HIGH` | TX power critical band (dBm) |
| `{$NT.OPTICAL.TEMP.WARN}` / `{$NT.OPTICAL.TEMP.CRIT}` | temperature warning / critical (°C) |

Set them on the host (or a template) to match the optic's datasheet. The grading
is done by `FaceplateBuilder::opticalState` (pure, unit-tested); a reading inside
all bands stays uncoloured.

## The template

Import **`templates/nt_optical_snmp.yaml`** (*NT Optical by SNMP (MikroTik)*) and
link it to a MikroTik switch/router that carries SFP cages, next to its SNMP
interface template. It adds:

- `nt.optical.walk` — one bulk SNMP walk over the three columns above.
- an **Optical port discovery** rule that creates, per optical `ifIndex`:
  - `nt.optical.rx[{#SNMPINDEX}]` (dBm, float)
  - `nt.optical.tx[{#SNMPINDEX}]` (dBm, float)
  - `nt.optical.temp[{#SNMPINDEX}]` (°C)

Polling interval is `{$NT.OPTICAL.INTERVAL}` (default 5m — optical levels drift
slowly). RX/TX are converted from the raw 0.001 dBm with a multiplier, so the
items read in dBm directly.

## Verify

```
snmpwalk -v2c -c <community> <switch> 1.3.6.1.4.1.14988.1.1.19.1.1.10
```

A populated cage answers a negative integer (e.g. `-3700` = −3.70 dBm); an empty
cage answers `0`. If the walk is empty the device is not MikroTik or has no SFP
optics, and this template does not apply.

A simulated device for the `tools/devnet` stack is included as
`tools/devnet/geraete/lab-sfp-optics.snmprec` (one populated SFP+ cage, one empty).
