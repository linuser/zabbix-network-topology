# Documentation — Network Topology for Zabbix

Start here. The module works out of the box for **nodes** and **LLDP/CDP edges**;
every other view — VLAN, PoE, loops, UniFi, floor plan, MAC finder — is **opt-in**
and needs one template or a handful of items, each documented in its own guide
below.

## Install

- **[INSTALL.md](INSTALL.md)** — requirements, where `modules/` lives,
  RHEL/SELinux, the dashboard widgets, building from source, troubleshooting.
  Bilingual (🇬🇧 / 🇩🇪).

The project [README](../README.md) carries a quickstart; INSTALL.md is the full
guide.

## Feature setup

| Guide | What it enables |
|---|---|
| **[LLDP-SETUP.md](LLDP-SETUP.md)** | The **edges**: LLDP/CDP neighbour tables over SNMP. Read this first for any "nodes but no edges" case — includes a vendor matrix (TP-Link / Ubiquiti / HP-Aruba / Cisco / Huawei / MikroTik) and a test command. |
| **[STP-SETUP.md](STP-SETUP.md)** | **Loop & ring detection** from the switches' Spanning-Tree state — safe redundant rings vs. a loop that is actually forwarding. One template (+ one optional cron). |
| **[SPOF-SETUP.md](SPOF-SETUP.md)** | **Chokepoints & redundancy (SPOF)** — where the network has *no* redundancy: single devices and single links whose failure splits it off, plus a per-device green/amber/red resilience light. Nothing to set up — pure graph analysis of the measured LLDP/CDP cabling; turn it on under **Layers → Analysis overlays**. |
| **[VLAN-SETUP.md](VLAN-SETUP.md)** | The **802.1Q VLAN** view — pick a VLAN and see only the devices and links it runs on. One template (standard Q-BRIDGE-MIB). |
| **[POE-SETUP.md](POE-SETUP.md)** | **Power-over-Ethernet** on the switch faceplate — the PoE class per port and the switch's power budget. One template. |
| **[OPTICAL-SETUP.md](OPTICAL-SETUP.md)** | **SFP/SFP+ optical diagnostics** (DDM) on the faceplate — RX/TX power and module temperature per optical port. One template (MikroTik `mtxrOptical`). |
| **[HW-SETUP.md](HW-SETUP.md)** | **Hardware health** — temperature, supply voltage and fans straight on the map, as a warning triangle, a detail-panel section and a KPI. A separate channel from problem severity. One template (standard ENTITY-SENSOR-MIB). |
| **[STACK-SETUP.md](STACK-SETUP.md)** | The **switch-stack badge** — a "×N" count on a stacked switch (StackWise / Virtual Chassis / VSF …), amber when a member is down. One template (standard ENTITY-MIB). |
| **[UNIFI-SETUP.md](UNIFI-SETUP.md)** | **UniFi gear** — switches, APs and the gateway with their ports and uplink topology, from the UniFi Network API templates. |
| **[PLAN-SETUP.md](PLAN-SETUP.md)** | The **Plan view** — an aerial photo or floor plan behind the map, devices dragged onto their real physical spot, live status on each. |
| **[FDB-SETUP.md](FDB-SETUP.md)** | The **MAC/IP finder** — "which switch port is this MAC on?" Four items added to a switch. |
| **[TOPO-HISTORY-SETUP.md](TOPO-HISTORY-SETUP.md)** | **Topology time-travel** — "how was it wired yesterday, and what changed?" One trapper item + the existing change-sender cron. |
| **[BLIND-SPOT-SETUP.md](BLIND-SPOT-SETUP.md)** | **Blind-spot alerting** — fire when a whole site goes dark from the central server because its monitoring proxy is offline. One template + the change-sender cron, but the sender must run as a **Super admin** (proxy state is super-admin-only). |
| **[PRESENCE-SETUP.md](PRESENCE-SETUP.md)** | **Presence & IP-conflict alerting** — fire when a device moves port, is re-addressed, or when two devices claim one IP (per host group). One template; rides the existing change-sender cron (no new cron), a read-only user is enough. |
| **[LINKGUESS-SETUP.md](LINKGUESS-SETUP.md)** | **Link-state correlation** — guess a switch-to-switch cable LLDP/CDP never reports, from matching traffic over time. One trapper item; rides the existing change-sender cron (hourly, no new cron); the map offers a dotted guess edge only after the pair stays correlated across many runs. |
| **[SERVICE-FOCUS-SETUP.md](SERVICE-FOCUS-SETUP.md)** | **Service focus** — look at one business service as a unit on the physical map: its hosts, the switch that connects them, and each host's check results. Pick it from the **Service ▾** toolbar menu or a host's detail panel. Two tags: `nt:service=<label>` on the hosts, `nt:check` on the measurement items; no template. Optionally name a matching Zabbix IT service to show its live status (OK / problem severity) in the banner and panel. |

## Working with the map

- **[SHARED-LAYOUT-HANDOFF.md](SHARED-LAYOUT-HANDOFF.md)** — who may edit the map
  everyone sees, and how a non–Super-Admin's layout becomes the shared map via
  export → import. No setup; explains the workflow and the permission boundary.

## Reference

- **[../README.md](../README.md)** — overview, features, screenshots
- **[../CHANGELOG.md](../CHANGELOG.md)** — version history
- **[../CONTRIBUTING.md](../CONTRIBUTING.md)** — how to contribute, and what the CI enforces
- **[../SECURITY.md](../SECURITY.md)** — reporting a vulnerability
- **[../ROADMAP.md](../ROADMAP.md)** — what's built, planned, and deliberately dropped

---

The feature guides are in English. The project README and INSTALL also carry a
German section (🇩🇪).
