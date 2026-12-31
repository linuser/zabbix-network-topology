# Network Topology for Zabbix

Zabbix 7.0 LTS / 7.4 / 8.0 frontend module for interactive network topology visualisation, built on Cytoscape.js and Leaflet.
*Zabbix 7.0 LTS / 7.4 / 8.0 Frontend-Modul für interaktive Netzwerk-Topologie-Visualisierungen mit Cytoscape.js und Leaflet.*

![Status](https://img.shields.io/badge/zabbix-7.0_LTS_%2B_7.4_%2B_8.0-red)
![Version](https://img.shields.io/github/v/release/linuser/zabbix-network-topology?label=version&color=blue)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)

**[🌐 zabfox.de](https://zabfox.de)** · **[💾 Repository](https://github.com/linuser/zabbix-network-topology)** · **[📋 Changelog](CHANGELOG.md)** · **[📦 Installation](docs/INSTALL.md)** · **[📚 Docs](docs/README.md)** · **[🤝 Contributing](CONTRIBUTING.md)**

**🇬🇧 [English](#-english) · 🇩🇪 [Deutsch](#-deutsch)**

> Technical module id: `network_topology` — the installation directory **must** carry exactly this name. *Das Installationsverzeichnis muss genau so heißen.*

---

## Screenshots

**Technical topology** — force-directed graph with severity rings, CPU/memory/ping/traffic pie charts, per-link weathermap and the key-figure row above the map.
*Technische Topologie — Force-Directed Graph mit Severity-Ringen, Pie-Charts, Per-Link-Weathermap und Kennzahlen-Zeile über der Karte.*

![Technical topology / technische Topologie](screenshots/visual.jpg)

**Neighbourhood beyond LLDP/CDP** — where no cable is announced (a firewall, a router, a VPN tunnel), edges are inferred from the bridge FDB, OSPF, BGP and ARP; each is a separate, toggleable edge type, and a far end with no monitored host becomes a ghost.
*Nachbarschaft jenseits LLDP/CDP — wo kein Kabel gemeldet wird (Firewall, Router, VPN-Tunnel), werden Kanten aus Bridge-FDB, OSPF, BGP und ARP abgeleitet; jede eine eigene, abschaltbare Kantenart, ein Fernende ohne überwachten Host wird ein Geist.*

![Neighbourhood beyond LLDP/CDP / Nachbarschaft jenseits LLDP/CDP](screenshots/beyond-lldp.jpg)

**What-if failure simulation** — right-click a host → "Simulate failure". The failed host greys out, every host that loses its path is marked red, and the banner counts them.
*What-if-Ausfallsimulation — Rechtsklick auf einen Host: der ausgefallene wird ausgegraut, jeder Host ohne Pfad rot markiert, das Banner zählt sie.*

![What-if simulation / What-if-Simulation](screenshots/simulation.gif)

**Redundancy traffic-light** — the SPOF overlay flags every chokepoint without a second path: articulation nodes and bridge edges whose loss would split the network off from its uplink. The key-figure row counts them.
*Redundanz-Ampel — das SPOF-Overlay markiert jeden Engpass ohne zweiten Weg: Artikulationsknoten und Brückenkanten, deren Ausfall das Netz vom Uplink abtrennt. Die Kennzahlen-Zeile zählt sie.*

![Redundancy traffic-light / Redundanz-Ampel](screenshots/redundancy.jpg)

**Drawing a link by hand** — Tools → *Draw link*, then click two hosts. The map dims everything else so the two ends stay obvious. The edge is stored **server-side** right away: a Super admin draws for everyone, anyone else for themselves.
*Verbindung von Hand ziehen — Tools → „Draw link", dann zwei Hosts anklicken. Die Karte dimmt alles andere, damit die beiden Enden sichtbar bleiben. Die Kante liegt sofort auf dem Server: ein Super-Admin zeichnet für alle, jeder andere für sich.*

![Drawing a manual link / Verbindung ziehen](screenshots/draw-link.gif)

**Item pivot with heatmap** — any item key pattern (e.g. `vfs.fs.size[*,pused]`) as columns across all hosts, colour-coded, with percentiles (P50/P95/P99) and CSV export.
*Item-Pivot mit Heatmap — beliebiges Item-Key-Pattern als Spalten über alle Hosts, farbcodiert, mit Perzentilen und CSV-Export.*

![Item pivot / Item-Pivot](screenshots/items-table.jpg)

**Endpoint bundling** — unmonitored leaf neighbours (workstations, phones, printers, cameras) fold into a single node with a count instead of cluttering the map; expand it on click. One node here stands for four endpoints on an access switch.
*Endgeräte-Bündelung — nicht überwachte Blatt-Nachbarn (Arbeitsplätze, Telefone, Drucker, Kameras) landen in einem Knoten mit Anzahl, statt die Karte zu überladen; Aufklappen per Klick. Ein Knoten steht hier für vier Endgeräte an einem Access-Switch.*

![Endpoint bundling / Endgeräte-Bündelung](screenshots/bundle.jpg)

**Per-link detail** — click an edge for the port pair, the LLDP/CDP confirmation, link uptime (`sysUpTime − ifLastChange`) and a per-port RX/TX sparkline.
*Link-Detail — Klick auf eine Kante zeigt das Portpaar, die LLDP/CDP-Bestätigung, die Link-Uptime (`sysUpTime − ifLastChange`) und einen RX/TX-Sparkline je Port.*

![Per-link detail / Link-Detail](screenshots/link-panel.jpg)

**Multi-group clustering** — select two or more host groups and the map draws each as its own lassoed, labelled cluster, with the links that cross between them kept visible. Here two sites, Berlin and München.
*Multi-Gruppen-Cluster — mehrere Hostgruppen wählen, und die Karte zeichnet jede als eigenes umrandetes, beschriftetes Cluster; die Verbindungen dazwischen bleiben sichtbar. Hier zwei Standorte, Berlin und München.*

![Multi-group clustering / Multi-Gruppen-Cluster](screenshots/cluster-groups.jpg)

<table>
<tr>
<td width="50%"><img src="screenshots/management.jpg" alt="Management"><br><sub><b>Management</b> — hosts grouped by device type, with problem badges and CPU/RAM per tile.<br><i>Hosts nach Gerätetyp gruppiert, mit Problem-Badges und CPU/RAM je Kachel.</i></sub></td>
<td width="50%"><img src="screenshots/health.jpg" alt="Health"><br><sub><b>Health</b> — health score per host group with a 14-day trend.<br><i>Health-Score pro Hostgruppe mit 14-Tage-Verlauf.</i></sub></td>
</tr>
<tr>
<td width="50%"><img src="screenshots/table.jpg" alt="Table / Tabelle"><br><sub><b>Table / Tabelle</b> — Nagios-style host list with status, type, IP, metrics and open problems.<br><i>Nagios-Style Hostliste mit Status, Typ, IP, Metriken und offenen Problemen.</i></sub></td>
<td width="50%"><img src="screenshots/geo.jpg" alt="Geo"><br><sub><b>Geo</b> — Leaflet map with host locations from the host inventory.<br><i>Leaflet-Karte mit Host-Standorten aus dem Host-Inventory.</i></sub></td>
</tr>
<tr>
<td width="50%"><img src="screenshots/stats.jpg" alt="Stats"><br><sub><b>Stats</b> — distribution by severity, device type and host group.<br><i>Verteilung nach Severity, Gerätetyp und Hostgruppe.</i></sub></td>
<td width="50%"><img src="screenshots/compliance.jpg" alt="Compliance"><br><sub><b>Compliance</b> — per-host checks (admin only): templates, interfaces, inventory, tags.<br><i>Prüfungen je Host (nur Admin): Templates, Interfaces, Inventory, Tags.</i></sub></td>
</tr>
<tr>
<td width="50%"><img src="screenshots/diagnose.jpg" alt="Diag"><br><sub><b>Diag</b> — backend telemetry (super admin only): cache hit rate, latencies, counts.<br><i>Backend-Telemetrie (nur Super-Admin): Cache-Trefferquote, Latenzen, Zählwerte.</i></sub></td>
<td width="50%"><img src="screenshots/widget.jpg" alt="Dashboard widgets / Dashboard-Widgets"><br><sub><b>Dashboard widgets</b> — the widget tiles on one Zabbix dashboard.<br><i>Die Widget-Kacheln auf einem Zabbix-Dashboard.</i></sub></td>
</tr>
</table>

---

## 🇬🇧 English

### What is this?

**Network Topology for Zabbix** is a frontend module for **Zabbix 7.0 LTS, 7.4 and 8.0** that visualises hosts, host groups, problems, traffic, health status and geo data as an **interactive network topology** — instead of seeing hosts as a flat list, you see _how_ they connect (discovered via LLDP/CDP), where it hurts, and what follows from it.

> **This is a page, not a dashboard widget.** The main module adds its own entry
> under **Monitoring → Network Topology**: a full screen with its own tabs, filters
> and detail panel. Worth saying plainly, because most community modules for
> Zabbix are widgets — so "module" tends to be read as "tile on a dashboard".
>
> | What | Needed? | Requires |
> |---|---|---|
> | **Main module** — the topology page | **required**, this is the product | Zabbix 7.0 LTS, 7.4 or 8.0 |
> | **Ten dashboard widgets** — tiles for existing dashboards | optional extras | Zabbix **7.0 LTS, 7.4 or 8.0**, and the main module installed *and* enabled |
>
> The widgets read the main module's data action and load Cytoscape from its
> assets; without it they show an error. Install the main module first.

Highlights: live graph with severity rings · **port-to-port weathermap** (measured link utilisation) · **key-figure row** above the map · **ghost nodes** for devices reported via LLDP that have no host in Zabbix · what-if failure simulation & root cause · capacity forecast · maintenance straight from the map · health score per host group · geo map · **ten dashboard widgets** · wallboard mode · German/English UI.

### Features

**Four visualisation modes**

- **Technical** — force-directed graph (Cytoscape.js). Nodes show CPU/memory/ping/traffic as pie charts, severity as ring colour.
- **Management** — a plain, non-technical overview ("what devices do we have, and are they up"): host cards in five readable categories (Network / Servers / Storage / Smart home & sensors / Devices), each with its device-type icon and a plain status — *Running / Warning / Critical* instead of Zabbix severities.
- **Table** — Nagios/Icinga-style host list in two modes: **Hosts** (status, type, IP, CPU, memory, ping, traffic, problems) and **Items** (pivot: hosts × items, e.g. every disk in the group).
- **Geo** — Leaflet map using GPS coordinates from the host inventory.

> **Item pivot — prerequisite (templates):** the built-in presets look for the item keys of the standard Linux templates. With none of them linked, the pivot stays empty ("no matching items") — the mechanism is fine, the items are simply missing.
>
> | Preset | Item keys | Provided by |
> |---|---|---|
> | Disks, block device IO | `vfs.fs.size[*,pused]`, `vfs.dev.util[*]`, `vfs.dev.*.rate[*]` | **Linux by Zabbix agent** |
> | CPU, memory | `system.cpu.util`, `vm.memory.size[*]` | same template |
> | Network | `net.if.in[*]`, `net.if.out[*]` | **Linux by Zabbix agent** |
> | Ping | `icmpping*` | **ICMP Ping** template |
>
> **SNMP switches** (`ifHCInOctets[…]`) and **Windows** expose *different* keys — use a **custom pattern** there; the dropdown lists the keys actually present under "Discovered".

**Layout**

- **Cluster modes** for multi-group selections: auto / columns / rows / off
- **Group view** — every host of a group collapsed into one aggregate node
- **Force layout** (cose), hierarchy, circle or concentric via toggle
- **Convex-hull lassos** around host groups

**Data flow**

- **Live refresh** every 30 s (can be turned off)
- **History mode** with slider — trigger state at the selected time (1 h/24 h/7 d)
- **Item pivot** — any item key pattern as columns
- **Manual links** between hosts and the **map layout** — stored server-side in two layers: a Super admin curates the map everyone sees, anyone else deviates personally. Notes and pins still live in `localStorage`. Both layers store the *complete* state, so a save that would overwrite someone else's concurrent change is **rejected instead of applied** — you get a notice and reload rather than silently losing the other person's work
- **Port-to-port edges** — on LLDP/SNMP switches each edge carries both the local **and** the remote port; the weathermap colours by *measured* per-interface utilisation instead of a node-level estimate ([LLDP-SETUP.md](docs/LLDP-SETUP.md))
- **Link quality score** — a 0–100 score per cable from errors, drops, utilisation, down-state and recent flaps (link uptime), coloured like the host health score. Toggle it on to colour edges by quality instead of utilisation; the edge panel shows the score and what pulled it down
- **Parallel links (LAG, bonding, several cables)** — one edge per cable, each with its own ports, counters and state. Zoomed in they fan out, in the overview they collapse into one line marked `×N` with the totals and an amber glow while a member is down. A failed member is a reported change of its own: *cable core Gi1/0/1 ↔ acc Te1/1/1 gone — 3 of 4 still up*
- **Loop & ring detection** — redundant cycles in the cable graph are found and classified from the switches' Spanning-Tree state: a ring that STP blocks somewhere is drawn **safe** (cyan), one that nothing blocks is a **loop risk** (red), and three active symptoms — STP topology churn, broadcast storm and MAC flapping — escalate it further. A ring a switch reports no STP for stays grey (*unknown*) — never a false alarm. Opt-in via one template ([STP-SETUP.md](docs/STP-SETUP.md)). A **self-loop** — a cable from a switch back into itself — forms no ring, so the **front panel** draws it instead: both ends as a loop (the STP-blocked port and its forwarding partner, amber arc + ⚠)
- **Switch stacks show a "×N" badge** — a stacked switch (StackWise / StackWise-Virtual, Juniper Virtual Chassis, Aruba VSF, …) is one node on the map; the badge says how many physical units sit behind it, and the detail panel reads "4 members". A failed member turns the badge amber and the panel adds "1 down". It counts the chassis from the standard ENTITY-MIB and reads the optional ENTITY-STATE-MIB for the member state — a single switch, or a modular chassis with line cards, gets no badge; the master unit is vendor-specific and deliberately not shown. Opt-in via the `NT Switch Stack by SNMP` template ([STACK-SETUP.md](docs/STACK-SETUP.md))
- **"Connected to" — which port a device hangs on** — the hosts table carries the far-end device and port, sorts and filters by them (`port:Gi1/0/8`) and exports as CSV: a patch list you can print and hold against the documentation. It survives the device going away, because edges age instead of vanishing — so for a dead access point it names the port it hung on last
- **Configurable colour scales** — Super admins set the thresholds and colours for both link scales (absolute traffic with weathermap off, utilisation % with it on) under *View → Color scales*; changes preview live, are stored in the module config and apply to all users. The colour guide shows the scale of the active mode and marks a customised one
- **Neighbourhood beyond LLDP/CDP** — where LLDP/CDP is silent (a firewall, a VPN tunnel, a site behind a router), edges are inferred from the bridge forwarding database (FDB), OSPF and BGP neighbours and the IP/ARP table — each a separate, toggleable edge type in the same graph, drawn fainter when only one side confirms it. A far end with no monitored host becomes a ghost. Opt-in per source: FDB/ARP via one template ([FDB-SETUP.md](docs/FDB-SETUP.md)), OSPF/BGP from the device's routing MIBs
- **Incident map** — click a problem host and the map isolates the outage: the likely trigger, the hosts behind it and the uplink path stay lit, healthy branches dim. *Firewall down · 14 hosts behind it unreachable*
- **Failure comparison (reverse what-if)** — which simulated single failure best explains what Zabbix observes? The expected blast radius of each candidate is ranked against the actually-affected hosts, with the counter-evidence and the next thing to measure. Forward too: pick a device and see what loses its path to the uplink
- **Redundancy traffic-light** — articulation points and bridge edges are flagged — a node or cable whose loss would split part of the network off from its uplink. Green where a second path exists, red where it does not (single point of failure)
- **Proxy perspective & blind-spot alarm** — colour each host by the proxy that measures it; when a proxy is down its hosts are a **blind spot** from the centre — *unreachable from the centre, perhaps healthy on site* — so a whole location lights up and points at WAN/VPN rather than the device. The count of blind hosts and sites can be pushed as a Zabbix metric with a ready HIGH trigger ([BLIND-SPOT-SETUP.md](docs/BLIND-SPOT-SETUP.md))
- **Topology time travel** — opt-in snapshots of the edge set go to Zabbix history; the history slider then diffs the cabling at a chosen time against now, highlighting edges that were there and are gone, and ones that are new ([TOPO-HISTORY-SETUP.md](docs/TOPO-HISTORY-SETUP.md))
- **Better Maps export** — export the topology to the Maps+ / Better Maps format for that plugin ([BETTERMAPS-FORMAT.md](docs/BETTERMAPS-FORMAT.md))

**Key figures and unmonitored devices**

- **A key-figure row above the map** — hosts, OK/warn/critical, edges and
  unmonitored neighbours at a glance. Compact chips, large tiles in wallboard
  mode (`?wallboard=1`). The same numbers are available as a dashboard tile
  (**NT KPI**), as a ring or a grid.
- **Ghost nodes** — devices a switch reports via LLDP/CDP for which **no host
  exists in Zabbix**. They appear dashed, with their origin (who reported
  them) and — where the device provides it — vendor, device type and MAC from
  the LLDP table. For admins, a menu entry opens Zabbix' own host form
  **pre-filled**; the host is created by Zabbix, not by the module. Where the
  neighbour gives no name but a chassis MAC, the vendor is read from the IEEE
  OUI table (and it says so plainly when the address is locally administered
  and has no vendor).
- **Unmonitored endpoints bundled** — a switch with dozens of workstations,
  printers and phones hanging off it drew dozens of ghost nodes that said
  nothing a single number would not. They now fold into one bundle node per
  switch, labelled with the count; a click opens it. Infrastructure neighbours
  (Bridge/Router/WLAN AP) are never bundled — the opposite of the "network
  gear only" filter: nothing is thrown away, only folded. Toggle in the toolbar.
- **Adjustable node size** — on a dense map the host points and their labels
  crowd each other. A toolbar control cycles the nodes through three sizes
  (small / normal / large) and scales the icons **and their labels together**,
  so it is the labels that stop overlapping, not just the circles. It restyles
  live without re-laying-out the map (positions, pins and focus stay put) and
  the choice is remembered per browser.
- **Device type from the protocol** — the icon comes from the host name and
  templates first, matching **model series, not vendor names**: a plain "UniFi"
  or "Omada" covers gateways, switches, cameras and access points alike and
  says nothing about what a device is. Where that yields nothing, the **LLDP
  capabilities** decide (IEEE 802.1AB: Bridge → switch, Router, WLAN AP). The
  device announces what it is, vendor-independently. `nt:icon` overrides both.
- **Service probe on click** — a context-menu entry checks a fixed list of 11
  ports and distinguishes *open* / *refused* / *timeout*. It runs on click
  only, never on its own; the address is resolved server-side through the
  Zabbix API so your permissions apply; requires Zabbix Admin and is throttled
  to 5 calls per minute.

**Custom host tags**

- `nt:icon=<type>` — override the device type (firewall/router/switch/server/storage/…)
- `nt:link=<label>|<url>` — custom link in the context menu (repeatable)
- `nt:show=<key>` — extra item value in the tooltip
- `nt:parent=<hostname>` — declare a carrier host (VM→hypervisor, container→node). Draws a directed **hosts** edge, and the what-if simulation treats it as a **hard dependency**: if the parent dies, the child dies — regardless of the network path.
- `nt:uplink=<hostname>:<port>` — say which **port** of which device this host hangs off. For everything that cannot report a neighbour: UPS, PDU, printer, older cameras. Draws the edge *and* pulls the counters of that port onto it — traffic, errors, discards, link speed — because the module keeps them per ifIndex anyway. The port may be the ifIndex (`8`) or its name (`Gi1/0/8`).
- `nt:expect=<hostname>` (optionally `nt:expect=<hostname>/<port>`, several allowed) — declare the **expected** neighbour and hold it against the **measured** LLDP/CDP topology (*soll vs ist*). Unlike `nt:uplink` this draws nothing by itself — it **verifies**. Turn on the **◇ Expected** toolbar toggle: an expected link that LLDP/CDP does not confirm is drawn as a red dashed edge — *misconnected* (the host hangs off something else) or *not seen* (it reports no neighbour at all). Matches stay quiet. The deviation count also shows as a KPI pill. For catching re-plugged cables and third-party work.
- `nt:vpn=<hostname>` (several allowed) — declare a **VPN tunnel** to a peer host as a **logical overlay edge**. Platform-independent on purpose — it works for WireGuard, OpenVPN and IPsec alike, where OSPF/BGP come from SNMP but VPNs have no common MIB. Turn on the **⇢ VPN tunnels** toolbar toggle: the tunnel is drawn purple with a dash-dot line over the physical topology. It is **logical, not a cable** — like OSPF/BGP/ARP it stays out of the physical analyses (SPOF, path, root cause, what-if): a tunnel fails *because* the link under it fails, not independently.
- `nt:lldp=<name>` — the name this host uses **on the wire**, when that differs from its name in Zabbix. Renamed hosts, an inventory name here against a config name there, a device that does not know its own hostname: the neighbours then report something Zabbix has never heard of, and the map draws a ghost next to the very host it means. Repeatable, up to four names.

**More UI**

Per-host detail panel (severity, metrics, interface, proxy, action buttons) · ghost nodes in three steps (off, network gear only, all) · per-edge detail panel (ports, utilization, a per-port RX/TX sparkline, how long the link has been up, errors and discards at the port, match confidence) · the computed path as a list · fullscreen · zoom + fit · mini-map · severity filter pills · search field with a small query language · layout presets.

The map renders **light or dark to match your Zabbix theme** — there is no
switch of its own. It decides by measuring the page's actual background
rather than by recognizing a theme name, so a new Zabbix theme or your own
theme CSS works without an update here.

### Installation

📦 **Full bilingual guide: [INSTALL.md](docs/INSTALL.md)** — requirements, RHEL/SELinux, widgets, building from source, troubleshooting.

Short version (the directory **must** be named `network_topology`):

```bash
# Where modules/ lives differs — packages from the Zabbix repo use
# /usr/share/zabbix/modules WITHOUT "ui". When unsure, look it up:
#   sudo find / -maxdepth 6 -type d -path '*zabbix*' -name modules
cd /usr/share/zabbix/ui/modules       # or /usr/share/zabbix/modules

sudo unzip ~/Downloads/network_topology.zip
sudo chown -R root:root network_topology
sudo systemctl reload php8.2-fpm      # service name depends on distro/PHP version
```

Then in the Zabbix UI: **Administration → General → Modules → Scan directory** → enable "Network Topology for Zabbix". Open it via **Monitoring → Network Topology for Zabbix**.

There is a guided path too: [`nt-install.sh`](nt-install.sh) detects the module path and php-fpm service itself, checks the environment first (`check`), and restores the SELinux context on RHEL/Rocky/Alma — without it the module simply does not show up there. [`nt-uninstall.sh`](nt-uninstall.sh) removes it again and names what stays behind on the server.

> **Don't install via `git clone`.** It places the entire repository under your web root, and Zabbix' nginx config only blocks `/\.ht` there, not `.git` — see [INSTALL.md](docs/INSTALL.md).

### Edges / topology (LLDP)

**Edges** come from the LLDP/CDP neighbour tables of your devices, delivered to Zabbix via SNMP. **Nodes but no edges?** → 📡 **[LLDP-SETUP.md](docs/LLDP-SETUP.md)**: what to configure on switches/clients/Zabbix, a **vendor matrix** (TP-Link / Ubiquiti / HP-Aruba / Cisco / Huawei / MikroTik) and a test command to verify.

> **The module does not speak SNMP — it reads Zabbix items.** Enabling LLDP on
> the device is only half the chain:
> `switch (LLDP on) → Zabbix items → this module`.
> The stock vendor templates (Huawei VRP, Cisco IOS, HP) do **not** collect the
> neighbour table, so link [`nt_lldp_snmp_template.yaml`](templates/nt_lldp_snmp_template.yaml)
> in addition. Then don't wait: discovery runs every **3 h** by default — use
> *Discovery rules → LLDP neighbor discovery → **Execute now***, and check under
> *Latest data* that `lldpRemSysName` items actually hold values. Until they do,
> the map is empty by design.

### Dashboard widgets (optional)

Five separate widget modules render the main module's data as dashboard tiles. They appear as **NT …** in the widget menu:

| Directory | Widget | What it shows |
|---|---|---|
| [`widgets/widget/`](widgets/widget/) | **NT Topology** | topology graph, reduced tech/mgmt view |
| [`widgets/widget_health/`](widgets/widget_health/) | **NT Health Score** | health score per host group |
| [`widgets/widget_table/`](widgets/widget_table/) | **NT Table** | table (status/CPU/mem/ping/traffic/problems) |
| [`widgets/widget_kpi/`](widgets/widget_kpi/) | **NT KPI** | key figures as a ring (severity distribution with the host count in the middle) or as a grid |
| [`widgets/widget_items/`](widgets/widget_items/) | **NT Items** | one item pattern pivoted across all hosts of the selected groups |
| [`widgets/widget_faceplate/`](widgets/widget_faceplate/) | **NT Faceplate** | front panel of one switch (8+2 … 48+6 ports): link state or speed per port, PoE, LLDP neighbour on hover, and an STP-blocked port / self-loop marked on the panel |
| [`widgets/widget_plan/`](widgets/widget_plan/) | **NT Plan** | floor plan or aerial image as a read-only tile, with device markers coloured by severity |
| [`widgets/widget_wlan/`](widgets/widget_wlan/) | **NT WLAN** | access points as a table: radios (channel + standard per band), client count, CPU/memory, status |
| [`widgets/widget_neighbours/`](widgets/widget_neighbours/) | **NT Neighbours** | one host and what hangs off it — one row per cable (neighbour, local port, speed, utilisation, traffic, status) |
| [`widgets/widget_insights/`](widgets/widget_insights/) | **NT Insights** | reports on the topology instead of drawing it: headline counts, anomalies (STP churn, broadcast storm, MAC flapping, LLDP gaps, self-loops), and the busiest links |

Most consume the same `network.topology.data` action (no second backend) and share its response: with several tiles on one dashboard the action is fetched **once**, not per tile. **Prerequisite:** the main module installed and enabled.

> **The widgets do not work standalone** — for two reasons: the data action `network.topology.data` is registered by the **main module**, and the topology widget additionally loads Cytoscape.js from its directory (`modules/network_topology/assets/js/`), so the ~360 KB library ships only once. Without the main module — or with it disabled — the tiles show an error ("main module unreachable" / "Cytoscape.js not loaded"). So install in this order: **main module first, widgets second.**

> **Zabbix version:** both the **main module and the widgets** run on **7.0 LTS, 7.4 and 8.0**. An earlier note here said the widgets were 7.4-only — on 7.0.28 in July they registered but stayed on "Loading…". Re-tested on **7.0.30** on 2026-09-24 with the dashboard widgets of the time: they render, no console errors. What changed in between is not established, so if a 7.0 of yours does hang, that is worth a report. On **Zabbix 8** the module and the widgets have been verified on the release candidates **8.0.0rc1 and rc2** — an 8.0 change to `Array.prototype.xor` had kept Cytoscape from loading, fixed since **5.5.3**; see the changelog.

### Security

- **CSRF:** read actions require `requireAjax()` (`X-Requested-With` header) — same-origin sessions can set it, cross-origin cannot (CORS preflight). **Four actions have outward effects** and additionally verify a real Zabbix CSRF token: maintenance windows (admin **plus** host write permission), manual links and map layout (the shared layer is Super admin only), and the port probe — the only one acting outside Zabbix, with a fixed port list and a target resolved server-side from the host ID, never supplied by the client. Details in [SECURITY.md](SECURITY.md).
- **Permissions:** every action checks the user type; client-supplied IDs are intersected against `API::…->get()` rather than trusted. The **shared layer** (manual links, map layout) lives in `module.config` and knows no permissions of its own, so it is filtered against the caller's visible hosts and groups before it is embedded in the page — otherwise the delivered JSON would enumerate host IDs, group IDs and LLDP-announced device names from parts of the network the user may not monitor.
- **XSS / escaping convention** (binding): every value from Zabbix or from the network — host/group/proxy/item names, item **values**, notes, IPs and especially **LLDP/CDP neighbour names** (announced by _foreign_ devices via SNMP; a rogue device can announce `<script>`) — must pass through `esc()` or be set via `textContent`. Two CI gates enforce this: [`tools/check-xss.sh`](tools/check-xss.sh) and ESLint `no-unsanitized` — both cover the widget modules as well.
- **SQL injection:** `(int)` casts / `dbConditionInt()`; exactly one raw query in the whole codebase (the last-value lookup, which **requires SQL history tables** — with Elasticsearch history storage the map shows nodes without metrics).
- **Throttling:** APCu when present, otherwise a weaker per-session fallback. Relevant mainly for the port probe, which works synchronously — APCu is therefore recommended, not merely optional.
- **Limits:** item pattern min. 3 non-wildcard chars / max. 5000 items · history max. 50,000 events and 7 days · spark max. 50 host ids · `nt:link` URL max. 2048 chars, http/https only.

Found a vulnerability? → [SECURITY.md](SECURITY.md) (please **not** as a public issue).

### Browsers

Current Chrome, Firefox, Safari, Edge. ES6 modules (no IE11), `fetch`, CSS `inset`. Mobile: touch + long-press for the context menu.

### Known limitations

- History mode replays severity only (CPU/memory/traffic stay live)
- Item pivot shows numeric items only (FLOAT/UINT64)
- History range capped at 7 days
- Geo tab needs hosts with `inventory.location_lat` + `location_lon`
- LLDP edges need neighbour items via SNMP → [LLDP-SETUP.md](docs/LLDP-SETUP.md)
- PoE class per port + switch power budget on the faceplate → [POE-SETUP.md](docs/POE-SETUP.md) (standard POWER-ETHERNET-MIB; the switch budget is empty on devices that don't fill `pethMainPse*`)
- SFP/SFP+ optical diagnostics (DDM) on the faceplate: RX/TX power + module temperature per optical port → [OPTICAL-SETUP.md](docs/OPTICAL-SETUP.md) (MikroTik `mtxrOptical`; empty cages show nothing)
- **VLAN** view — pick an 802.1Q VLAN and dim everything not on it → [VLAN-SETUP.md](docs/VLAN-SETUP.md) (standard Q-BRIDGE-MIB; measure a switch with `nt-vlan-probe.sh` first — MikroTik/TP-Link keep VLANs in a private MIB)
- **Plan** view — put an aerial or floor plan behind the map and drag devices onto their real spot → [PLAN-SETUP.md](docs/PLAN-SETUP.md) (the image lives in Zabbix's own image store; positions are saved per view)
- Zabbix 7.0+ for proxy group info (empty on 6.x)
- Everything runs on **7.0 LTS, 7.4 and 8.0** — widgets included; 7.x re-tested on 7.0.30, 8.0 verified on 8.0.0rc1

### Feedback & contributing

- **Found a bug?** → [open an issue](https://github.com/linuser/zabbix-network-topology/issues). Please include your Zabbix version, PHP version, and for missing edges the SNMP vendor.
- **Want to send a patch?** → [CONTRIBUTING.md](CONTRIBUTING.md) — it lists the eight rules CI enforces strictly.
- **Security issue?** → [SECURITY.md](SECURITY.md), confidentially by mail.

### Thanks

**[@christos-diamantis](https://github.com/christos-diamantis)** has shaped a
large part of 5.1.1 and 5.2.0 — the `walk[]` rework of the LLDP template, the
host + hop-radius scope with focus mode, and the mode-aware color guide with
configurable scales. He tests against real hardware (FortiGate, MikroTik,
Huawei) and sends the patch along with the report. Several of the defects he
found had been in the module since the code was written.

---

## 🇩🇪 Deutsch

### Was ist das?

**Network Topology for Zabbix** ist ein Frontend-Modul für **Zabbix 7.0 LTS, 7.4 und 8.0**, das Hosts, Hostgruppen, Probleme, Traffic, Health-Status und Geodaten als **interaktive Netzwerk-Topologie** visualisiert — statt Hosts nur in Listen zu sehen, zeigt es, _wie_ sie zusammenhängen (via LLDP/CDP entdeckt), wo es klemmt und was daraus folgt.

> **Das ist eine Seite, kein Dashboard-Widget.** Das Hauptmodul legt einen eigenen
> Eintrag unter **Monitoring → Network Topology** an: eine vollständige Ansicht mit
> eigenen Tabs, Filtern und Detail-Panel. Das sei ausdrücklich gesagt, weil die
> meisten Community-Module für Zabbix Widgets sind — „Modul" wird deshalb leicht
> als „Kachel auf einem Dashboard" gelesen.
>
> | Was | Nötig? | Braucht |
> |---|---|---|
> | **Hauptmodul** — die Topologie-Seite | **erforderlich**, das ist das Produkt | Zabbix 7.0 LTS, 7.4 oder 8.0 |
> | **Zehn Dashboard-Widgets** — Kacheln für bestehende Dashboards | optionale Zugabe | Zabbix **7.0 LTS, 7.4 oder 8.0**, dazu das installierte *und* aktivierte Hauptmodul |
>
> Die Widgets nutzen die Daten-Action des Hauptmoduls und laden Cytoscape aus
> dessen Assets; ohne es zeigen sie eine Fehlermeldung. Erst das Hauptmodul.

Highlights: Live-Graph mit Severity-Ringen · **Port-zu-Port-Weathermap** (gemessene Link-Auslastung) · **Kennzahlen-Zeile** über der Karte · **Ghost-Knoten** für per LLDP gemeldete Geräte ohne Host in Zabbix, **unüberwachte Endgeräte je Switch gebündelt** · What-if-Ausfallsimulation & Root-Cause · Kapazitäts-Forecast · Wartung direkt aus der Karte · Health-Score pro Hostgruppe · Geo-Karte · **zehn Dashboard-Widgets** · Wallboard-Modus · DE/EN.

### Features

**Vier Visualisierungs-Modi**

- **Technisch** — Force-Directed Graph mit Cytoscape.js. Knoten zeigen CPU/Memory/Ping/Traffic als Pie-Charts, Severity als Ring-Farbe.
- **Management** — eine schlichte Laiensicht („welche Geräte haben wir, und laufen sie"): Host-Karten in fünf verständlichen Kategorien (Netzwerk / Server / Speicher / Smart Home & Sensoren / Geräte), jede mit Gerätetyp-Icon und Klartext-Status — *Läuft / Warnung / Kritisch* statt Zabbix-Severities.
- **Tabelle** — Nagios/Icinga-Style Hostliste mit zwei Modi: **Hosts** (Status, Type, IP, CPU, Memory, Ping, Traffic, Probleme) und **Items** (Pivot: Hosts × Items, z. B. alle Disks der Hostgruppe).
- **Geo** — Leaflet-Karte mit GPS-Koordinaten aus dem Host-Inventory.

> **Items-Pivot — Voraussetzung (Templates):** Die eingebauten Presets suchen nach den Item-Keys der Standard-Linux-Templates. Ist keines davon zugewiesen, bleibt die Pivot leer („Keine matching Items gefunden") — der Mechanismus ist ok, es fehlen nur die passenden Items.
>
> | Preset | Item-Keys | Liefert das Template |
> |---|---|---|
> | Disks, Block-Device-IO | `vfs.fs.size[*,pused]`, `vfs.dev.util[*]`, `vfs.dev.*.rate[*]` | **Linux by Zabbix agent** |
> | CPU, Memory | `system.cpu.util`, `vm.memory.size[*]` | dasselbe Template |
> | Netz | `net.if.in[*]`, `net.if.out[*]` | **Linux by Zabbix agent** |
> | Ping | `icmpping*` | Template **ICMP Ping** |
>
> **SNMP-Switches** (`ifHCInOctets[…]`) und **Windows** liefern *andere* Keys — dafür ein **Custom-Pattern** eingeben; das Dropdown zeigt unter „Discovered" die real vorhandenen Keys.

**Layout**

- **Cluster-Modi** für Multi-Group-Auswahl: Auto / Spalten / Reihen / Aus
- **Group-View** — alle Hosts einer Gruppe als ein Aggregat-Knoten
- **Force-Layout** (cose), Hierarchie, Kreis oder Concentric per Toggle
- **Convex-Hull-Lassos** um Hostgroups

**Datenfluss**

- **Live-Refresh** alle 30 s (abschaltbar)
- **History-Mode** mit Slider — Trigger-Status zur ausgewählten Zeit (1 h/24 h/7 d)
- **Item-Pivot** — beliebiges Item-Key-Pattern als Spalten
- **Manuelle Links** zwischen Hosts und **Kartenanordnung** — serverseitig, in zwei Ebenen: ein Super-Admin pflegt die für alle sichtbare Karte, jeder andere weicht persönlich davon ab. Notizen und Pins liegen weiterhin im `localStorage`. Beide Ebenen speichern den *vollständigen* Zustand; ein Speichern, das die gleichzeitige Änderung eines anderen überschreiben würde, wird deshalb **abgelehnt statt ausgeführt** — mit Hinweis und Neuladen, statt die Arbeit des anderen stillschweigend zu verlieren
- **Port-zu-Port-Kanten** — auf LLDP/SNMP-Switches trägt jede Kante lokalen **und** Remote-Port; die Weathermap färbt nach *gemessener* Per-Interface-Auslastung statt Node-Schätzung ([LLDP-SETUP.md](docs/LLDP-SETUP.md#port-to-port--per-link-weathermap))
- **Link-Quality-Score** — ein 0–100-Güte-Wert je Kabel aus Errors, Drops, Auslastung, Down-Zustand und kürzlichen Flaps (Link-Uptime), gefärbt wie der Host-Health-Score. Als Toggle färbt er die Kanten nach Güte statt Auslastung; das Kanten-Panel zeigt den Score und was ihn drückt
- **Parallele Links (LAG, Bonding, mehrere Kabel)** — eine Kante je Kabel, jede mit eigenen Ports, Zählern und Zustand. Hineingezoomt fächern sie auf, in der Übersicht klappen sie zu einer Linie mit `×N` zusammen, mit den Summen und bernsteinfarbener Glut, solange ein Member ausgefallen ist. Ein ausgefallenes Kabel ist eine eigene Meldung: *cable core Gi1/0/1 ↔ acc Te1/1/1 gone — 3 of 4 still up*
- **Loop- & Ring-Erkennung** — redundante Zyklen im Kabelgraphen werden gefunden und über den Spanning-Tree-Zustand der Switches klassifiziert: ein Ring, den STP irgendwo blockt, erscheint **sicher** (cyan), ein ungeblockter als **Loop-Gefahr** (rot), und drei aktive Symptome — STP-Topology-Churn, Broadcast-Storm und MAC-Flapping — eskalieren ihn weiter. Ein Ring ohne STP-Daten bleibt grau (*unknown*) — nie ein Fehlalarm. Opt-in über ein Template ([STP-SETUP.md](docs/STP-SETUP.md)). Ein **Selbst-Loop** — ein Kabel vom Switch auf sich selbst — bildet keinen Ring, also zeichnet ihn die **Frontblende**: beide Enden als Loop (der STP-geblockte Port und sein weiterleitender Partner, amberner Bogen + ⚠)
- **Gestackte Switches zeigen ein „×N"-Badge** — ein Stack (StackWise / StackWise-Virtual, Juniper Virtual Chassis, Aruba VSF, …) ist auf der Karte ein Knoten; das Badge sagt, wie viele physische Einheiten dahinterstecken, das Detail-Panel schreibt „4 members". Ein ausgefallenes Member färbt das Badge bernsteinfarben, das Panel ergänzt „1 down". Gezählt werden die Chassis aus der Standard-ENTITY-MIB, der Member-Zustand kommt aus der optionalen ENTITY-STATE-MIB — ein einzelner Switch oder ein modulares Chassis mit Line-Cards bekommt keins; welche Einheit der Master ist, ist herstellerspezifisch und wird bewusst nicht gezeigt. Opt-in über das Template `NT Switch Stack by SNMP` ([STACK-SETUP.md](docs/STACK-SETUP.md))
- **„Connected to" — an welchem Port ein Gerät hängt** — die Hosts-Tabelle trägt Gerät und Port der Gegenseite, sortiert und filtert danach (`port:Gi1/0/8`) und exportiert als CSV: eine Patchliste zum Ausdrucken und gegen die Dokumentation halten. Sie überlebt das Verschwinden des Geräts, weil Kanten altern statt zu verschwinden — bei einem toten Access Point steht dort der Port, an dem er zuletzt hing
- **Konfigurierbare Farbskalen** — Super-Admins setzen Schwellen und Farben beider Kantenskalen (absoluter Traffic bei Weathermap aus, Auslastung in % bei an) unter *View → Farbskalen…*; Änderungen sind sofort als Vorschau sichtbar, liegen in der Modul-Config und gelten für alle. Der Farbcode zeigt die Skala des aktiven Modus und kennzeichnet eine angepasste
- **Nachbarschaft jenseits LLDP/CDP** — wo LLDP/CDP schweigt (eine Firewall, ein VPN-Tunnel, ein Standort hinter einem Router), werden Kanten aus der Bridge-FDB, OSPF- und BGP-Nachbarn und der IP/ARP-Tabelle abgeleitet — jede eine eigene, abschaltbare Kantenart im selben Graphen, blasser gezeichnet, wenn nur eine Seite sie bestätigt. Ein Fernende ohne überwachten Host wird ein Geist. Opt-in je Quelle: FDB/ARP über ein Template ([FDB-SETUP.md](docs/FDB-SETUP.md)), OSPF/BGP aus den Routing-MIBs des Geräts
- **Störungskarte** — Klick auf einen betroffenen Host, und die Karte isoliert die Störung: der vermutete Auslöser, die Hosts dahinter und der Uplink-Pfad bleiben hell, gesunde Zweige treten zurück. *Firewall ausgefallen · 14 Hosts dahinter unerreichbar*
- **Ausfallvergleich (umgekehrtes What-if)** — welcher simulierte Einzelausfall erklärt das Beobachtete am besten? Der erwartete Wirkungsbereich jedes Kandidaten wird gegen die tatsächlich betroffenen Hosts gerankt, mit Gegenbeleg und dem nächsten Prüfpunkt. Auch vorwärts: ein Gerät wählen und sehen, was seinen Weg zum Uplink verliert
- **Redundanz-Ampel** — Artikulationspunkte und Brückenkanten werden markiert — ein Knoten oder Kabel, dessen Ausfall einen Teil des Netzes vom Uplink abschneidet. Grün, wo ein zweiter Weg existiert, rot, wo nicht (Single Point of Failure)
- **Proxy-Perspektive & Blind-Fleck-Alarm** — jeden Host nach dem messenden Proxy einfärben; fällt ein Proxy aus, sind seine Hosts aus Sicht der Zentrale ein **blinder Fleck** — *aus der Zentrale unerreichbar, vor Ort evtl. gesund* — ein ganzer Standort leuchtet auf und lenkt auf WAN/VPN statt auf das Gerät. Die Zahl blinder Hosts und Standorte lässt sich als Zabbix-Metrik mit fertigem HIGH-Trigger pushen ([BLIND-SPOT-SETUP.md](docs/BLIND-SPOT-SETUP.md))
- **Topologie-Zeitreise** — opt-in Snapshots des Kantenstands gehen in die Zabbix-History; der History-Regler difft dann die Verkabelung zu einer gewählten Zeit gegen jetzt und hebt Kanten hervor, die damals da waren und fehlen, und neue ([TOPO-HISTORY-SETUP.md](docs/TOPO-HISTORY-SETUP.md))
- **Better-Maps-Export** — die Topologie ins Maps+/Better-Maps-Format für dieses Plugin exportieren ([BETTERMAPS-FORMAT.md](docs/BETTERMAPS-FORMAT.md))

**Kennzahlen und unüberwachte Geräte**

- **Kennzahlen-Zeile über der Karte** — Hosts, OK/Warn/Krit., Kanten und
  unüberwachte Nachbarn auf einen Blick. Kompakte Chips, im Wallboard-Modus
  (`?wallboard=1`) große Kacheln. Dieselben Zahlen gibt es als Dashboard-Kachel
  (**NT KPI**), wahlweise als Ring oder Raster.
- **Ghost-Knoten** — Geräte, die ein Switch per LLDP/CDP meldet, für die es
  aber **keinen Host in Zabbix gibt**. Sie erscheinen gestrichelt, mit
  Herkunftsangabe (wer sie gemeldet hat) und — sofern das Gerät es liefert —
  Hersteller, Gerätetyp und MAC aus der LLDP-Tabelle. Für Admins öffnet ein
  Menüeintrag Zabbix' eigenes Host-Formular **vorbefüllt**; angelegt wird der
  Host von Zabbix, nicht vom Modul. Meldet der Nachbar keinen Namen, aber eine
  Chassis-MAC, kommt der Hersteller aus der IEEE-OUI-Tabelle (und sagt klar
  dazu, wenn die Adresse lokal vergeben ist und keinen Hersteller hat).
- **Unüberwachte Endgeräte gebündelt** — ein Switch mit Dutzenden
  Arbeitsplatzrechnern, Druckern und Telefonen zeichnete Dutzende Ghost-Knoten,
  die nichts sagten, was eine einzelne Zahl nicht auch sagt. Sie klappen jetzt
  zu einem Bündel-Knoten je Switch zusammen, beschriftet mit der Anzahl; ein
  Klick öffnet ihn. Infrastruktur-Nachbarn (Bridge/Router/WLAN AP) werden nie
  gebündelt — das Gegenteil des „nur Netzgeräte"-Filters: nichts wird
  weggeworfen, nur eingeklappt. Umschalter in der Toolbar.
- **Einstellbare Knotengröße** — auf einer dichten Karte drängen sich
  Host-Punkte und ihre Beschriftungen. Ein Toolbar-Schalter zieht die Knoten
  durch drei Größen (klein / normal / groß) und skaliert dabei Symbole **und
  Labels gemeinsam**, damit sich nicht nur die Kreise, sondern auch die
  Beschriftungen entzerren. Wird live umgestylt, ohne die Karte neu zu layouten
  (Positionen, Pins und Fokus bleiben), und pro Browser gemerkt.
- **Gerätetyp aus dem Protokoll** — welches Symbol ein Knoten bekommt, leitet
  sich zuerst aus Name und Template ab, und zwar über **Modellreihen, nicht über
  Herstellernamen**: ein bloßes „UniFi" oder „Omada" umfasst Gateways, Switches,
  Kameras und Accesspoints gleichermaßen und sagt nichts darüber, *was* ein
  Gerät ist. Greift das nicht, entscheiden die **LLDP-Capabilities** (IEEE
  802.1AB: Bridge → Switch, Router, WLAN AP). Das Gerät sagt selbst, was es ist,
  herstellerunabhängig. `nt:icon` überstimmt beides.
- **Dienste-Probe auf Klick** — im Kontextmenü eines Hosts prüft ein Eintrag
  eine feste Liste von 11 Ports und unterscheidet *offen* / *abgewiesen* /
  *Zeitüberschreitung*. Läuft nur auf Klick, nie von selbst; die Adresse löst
  der Server über die Zabbix-API auf, damit die Rechte des Benutzers greifen;
  Zabbix-Admin nötig, auf 5 Aufrufe pro Minute gedrosselt.

**Custom-Tags am Host**

- `nt:icon=<typ>` — Device-Type überschreiben (firewall/router/switch/server/storage/…)
- `nt:link=<label>|<url>` — Custom-Link im Kontextmenü (mehrfach möglich)
- `nt:show=<key>` — zusätzlicher Item-Wert im Tooltip
- `nt:parent=<hostname>` — Träger-Host deklarieren (VM→Hypervisor, Container→Node). Zeichnet eine gerichtete **hosts**-Kante und gilt der What-if-Simulation als **harte Abhängigkeit**: fällt der Parent aus, fällt der Child — unabhängig vom Netzpfad.
- `nt:uplink=<hostname>:<port>` — an welchem **Port** welches Geräts dieser Host hängt. Für alles, was keinen Nachbarn melden kann: USV, PDU, Drucker, ältere Kameras. Zeichnet die Kante *und* hängt die Zähler dieses Ports daran — Verkehr, Fehler, Discards, Geschwindigkeit —, weil das Modul sie ohnehin je ifIndex vorhält. Der Port darf der ifIndex sein (`8`) oder sein Name (`Gi1/0/8`).
- `nt:expect=<hostname>` (optional `nt:expect=<hostname>/<port>`, mehrfach erlaubt) — den **erwarteten** Nachbarn deklarieren und gegen die **gemessene** LLDP/CDP-Topologie halten (*Soll gegen Ist*). Anders als `nt:uplink` zeichnet es nichts von sich aus — es **prüft**. Toolbar-Toggle **◇ Soll/Ist** anschalten: eine erwartete Verbindung, die LLDP/CDP nicht bestätigt, erscheint als rot gestrichelte Kante — *falsch gesteckt* (hängt woanders) oder *nicht gesehen* (meldet gar keinen Nachbarn). Treffer bleiben unauffällig. Die Zahl der Abweichungen steht auch als KPI-Pille. Fängt umgesteckte Kabel und Fremdfirmen-Arbeiten.
- `nt:vpn=<hostname>` (mehrfach erlaubt) — einen **VPN-Tunnel** zu einem Peer-Host als **logische Overlay-Kante** deklarieren. Bewusst plattformunabhängig — es funktioniert für WireGuard, OpenVPN und IPsec gleichermaßen, denn anders als OSPF/BGP (per SNMP) haben VPNs keine gemeinsame MIB. Toolbar-Toggle **⇢ VPN-Tunnel** anschalten: der Tunnel wird lila mit Strich-Punkt-Linie über der physischen Topologie gezeichnet. Er ist **logisch, kein Kabel** — wie OSPF/BGP/ARP bleibt er aus den physischen Analysen (SPOF, Pfad, Root-Cause, What-if) heraus: ein Tunnel fällt aus, *weil* die Leitung darunter fällt, nicht unabhängig.
- `nt:lldp=<name>` — der Name, unter dem dieser Host **auf dem Draht** auftritt, wenn er vom Namen in Zabbix abweicht. Umbenannte Hosts, ein Inventarname hier gegen einen Konfigurationsnamen dort, ein Gerät, das seinen Hostnamen nicht kennt: Die Nachbarn melden dann etwas, das es in Zabbix nicht gibt, und die Karte zeichnet einen Geist neben genau dem Host, den sie meinen. Mehrfach erlaubt, bis zu vier Namen.

**Weitere UI**

Detail-Panel je Host (Severity, Metriken, Interface, Proxy, Action-Buttons) · Detail-Panel je Kante (Ports, Auslastung, RX/TX-Sparkline je Port, wie lange der Link schon steht, Errors und Discards am Port, Zuordnungssicherheit) · der berechnete Pfad als Liste · Fullscreen · Zoom + Fit · Mini-Map · Severity-Filter-Pills · Suchfeld mit Query-Sprache · Layout-Presets.

Die Karte zeichnet **hell oder dunkel wie dein Zabbix-Theme** — einen eigenen
Schalter gibt es nicht. Entschieden wird an der gemessenen Hintergrundfarbe
der Seite, nicht am Namen des Themes: ein neues Zabbix-Theme oder eigenes
Theme-CSS funktioniert damit ohne Anpassung hier.

### Installation

📦 **Ausführliche, zweisprachige Anleitung: [INSTALL.md](docs/INSTALL.md)** — Voraussetzungen, RHEL/SELinux, Widgets, Aus-Source-Bauen, Troubleshooting.

Kurzfassung (das Verzeichnis **muss** `network_topology` heißen):

```bash
# Wo modules/ liegt, ist nicht ueberall gleich — Pakete aus dem Zabbix-Repo
# nutzen /usr/share/zabbix/modules OHNE "ui". Im Zweifel suchen:
#   sudo find / -maxdepth 6 -type d -path '*zabbix*' -name modules
cd /usr/share/zabbix/ui/modules       # oder /usr/share/zabbix/modules

sudo unzip ~/Downloads/network_topology.zip
sudo chown -R root:root network_topology
sudo systemctl reload php8.2-fpm      # Dienstname je nach Distro/PHP-Version
```

Dann in der Zabbix-UI: **Administration → General → Modules → Scan directory** → „Network Topology for Zabbix" aktivieren. Aufruf über **Monitoring → Network Topology for Zabbix**.

Es geht auch geführt: [`nt-install.sh`](nt-install.sh) erkennt Modulpfad und php-fpm-Dienst selbst, prüft die Umgebung vorher (`check`) und setzt auf RHEL/Rocky/Alma den SELinux-Kontext — ohne den erscheint das Modul dort schlicht nicht. [`nt-uninstall.sh`](nt-uninstall.sh) räumt wieder ab und nennt dabei, was serverseitig zurückbleibt.

> **Nicht per `git clone` installieren.** Der Weg legt das gesamte Repository unter den Web-Root, und Zabbix' nginx-Konfiguration sperrt dort nur `/\.ht`, nicht `.git` — siehe [INSTALL.md](docs/INSTALL.md).

### Kanten / Topologie (LLDP)

Die **Verbindungen (Kanten)** entstehen aus den LLDP/CDP-Nachbar-Tabellen der Geräte, die per SNMP an Zabbix geliefert werden. **Knoten da, aber keine Kanten?** → 📡 **[LLDP-SETUP.md](docs/LLDP-SETUP.md)** (englisch): was auf Switches/Clients/Zabbix zu tun ist, eine **Vendor-Matrix** (TP-Link / Ubiquiti / HP-Aruba / Cisco / Huawei / MikroTik) und ein Test-Kommando zum Gegenchecken.

> **Das Modul spricht kein SNMP — es liest Zabbix-Items.** LLDP am Gerät
> einzuschalten ist nur die halbe Kette:
> `Switch (LLDP an) → Zabbix-Items → dieses Modul`.
> Die offiziellen Vendor-Templates (Huawei VRP, Cisco IOS, HP) sammeln die
> Nachbar-Tabelle **nicht** — zusätzlich [`nt_lldp_snmp_template.yaml`](templates/nt_lldp_snmp_template.yaml)
> linken. Und dann nicht warten: die Discovery läuft per Default alle **3 h** →
> *Discovery rules → LLDP neighbor discovery → **Execute now***, danach unter
> *Latest data* prüfen, ob `lldpRemSysName`-Items wirklich Werte haben. Vorher
> ist die Karte zwangsläufig leer.

### Dashboard-Widgets (optional)

Fünf separate Widget-Module rendern die Daten des Hauptmoduls in Dashboard-Kacheln. Im Widget-Menü heißen sie **NT …**:

| Verzeichnis | Widget | Inhalt |
|---|---|---|
| [`widgets/widget/`](widgets/widget/) | **NT Topology** | Topologie-Graph, reduzierte Tech-/Mgmt-Sicht |
| [`widgets/widget_health/`](widgets/widget_health/) | **NT Health Score** | Health-Score pro Hostgruppe |
| [`widgets/widget_table/`](widgets/widget_table/) | **NT Table** | Tabelle (Status/CPU/Mem/Ping/Traffic/Probleme) |
| [`widgets/widget_kpi/`](widgets/widget_kpi/) | **NT KPI** | Kennzahlen als Ring (Severity-Verteilung mit Host-Zahl in der Mitte) oder als Raster |
| [`widgets/widget_items/`](widgets/widget_items/) | **NT Items** | ein Item-Muster über alle Hosts der gewählten Gruppen gepivotet |
| [`widgets/widget_faceplate/`](widgets/widget_faceplate/) | **NT Faceplate** | Frontansicht eines Switches (8+2 … 48+6 Ports): Link-Status oder -Speed je Port, PoE, LLDP-Nachbar im Tooltip, und ein STP-geblockter Port / Selbst-Loop auf der Blende markiert |
| [`widgets/widget_plan/`](widgets/widget_plan/) | **NT Plan** | Grundriss oder Luftbild als read-only Kachel, Geräte-Marker nach Severity gefärbt |
| [`widgets/widget_wlan/`](widgets/widget_wlan/) | **NT WLAN** | Access Points als Tabelle: Funkbänder (Kanal + Standard je Band), Client-Zahl, CPU/Speicher, Status |
| [`widgets/widget_neighbours/`](widgets/widget_neighbours/) | **NT Neighbours** | ein Host und was dranhängt — je Kabel eine Zeile (Nachbar, lokaler Port, Speed, Auslastung, Traffic, Status) |
| [`widgets/widget_insights/`](widgets/widget_insights/) | **NT Insights** | berichtet über die Topologie, statt sie zu zeichnen: Kennzahlen, Auffälligkeiten (STP-Churn, Broadcast-Storm, MAC-Flapping, LLDP-Lücken, Selbst-Loops) und die lautesten Kanten |

Die meisten nutzen dieselbe `network.topology.data`-Action (kein zweites Backend) und teilen sich deren Antwort: liegen mehrere Kacheln auf einem Dashboard, wird die Action **einmal** abgefragt, nicht je Kachel. **Voraussetzung:** Hauptmodul installiert + aktiviert.

> **Die Widgets funktionieren nicht eigenständig** — und zwar aus zwei Gründen: Die Daten-Action `network.topology.data` registriert das **Hauptmodul**, und das Topologie-Widget lädt zusätzlich Cytoscape.js aus dessen Verzeichnis (`modules/network_topology/assets/js/`), damit die ~360 KB große Bibliothek nur einmal im Paket liegt. Fehlt oder deaktivierst du das Hauptmodul, zeigen die Kacheln eine Fehlermeldung („Hauptmodul nicht erreichbar" bzw. „Cytoscape.js not loaded"). Reihenfolge beim Installieren also: **erst Hauptmodul, dann Widgets.**

> **Zabbix-Version:** **Hauptmodul und Widgets** laufen auf **7.0 LTS, 7.4 und 8.0**. Hier stand früher, die Widgets seien 7.4-only — auf 7.0.28 blieben sie im Juli auf „Loading…" stehen. Am 2026-09-24 auf **7.0.30** mit den damaligen Dashboard-Widgets nachgeprüft: sie rendern, keine Konsolenfehler. Was sich dazwischen geändert hat, ist nicht geklärt — wenn ein 7.0 bei dir doch hängt, ist das eine Meldung wert. Auf **Zabbix 8** sind Modul und Widgets auf den Release Candidates **8.0.0rc1 und rc2** verifiziert — eine 8.0-Änderung an `Array.prototype.xor` hatte Cytoscape am Laden gehindert, seit **5.5.3** behoben; siehe Changelog.

### Sicherheit

- **CSRF:** Lesende Actions prüfen `requireAjax()` (Header `X-Requested-With`) — same-origin-Sessions können ihn setzen, cross-origin nicht (CORS-Preflight). **Vier Actions wirken nach außen** und prüfen zusätzlich einen echten Zabbix-CSRF-Token: Wartungsfenster (Admin **plus** Host-Schreibrecht), manuelle Kanten und Kartenanordnung (geteilte Ebene nur Super-Admin) sowie der Portscan — der einzige mit Wirkung außerhalb von Zabbix, mit fester Portliste und einem Ziel, das serverseitig aus der Host-ID aufgelöst wird, nie vom Client kommt. Details in [SECURITY.md](SECURITY.md).
- **Permissions:** Alle Actions prüfen den User-Typ; IDs vom Client werden gegen `API::…->get()` geschnitten statt ihnen zu vertrauen. Die **geteilte Ebene** (manuelle Kanten, Kartenanordnung) liegt in `module.config` und kennt selbst keine Rechte — sie wird deshalb vor dem Einbetten gegen die für den Aufrufer sichtbaren Hosts und Gruppen gefiltert. Ohne das würde das ausgelieferte JSON Host-IDs, Gruppen-IDs und per LLDP annoncierte Gerätenamen aus Netzteilen ohne Zugriff aufzählen.
- **XSS / Escaping-Konvention** (verbindlich): Jeder Wert aus Zabbix oder dem Netz — Host-/Gruppen-/Proxy-/Item-Name, Item-**Werte**, Notizen, IP und v. a. **LLDP/CDP-Nachbarnamen** (kommen per SNMP von _fremden_ Geräten; ein Rogue-Device kann `<script>` announcen) — muss durch `esc()` laufen oder über `textContent` gesetzt werden. Zwei CI-Gates wachen darüber: [`tools/check-xss.sh`](tools/check-xss.sh) und ESLint `no-unsanitized` — beide decken auch die Widget-Module ab.
- **SQL-Injection:** `(int)`-Cast bzw. `dbConditionInt()`; genau eine Rohquery im gesamten Code (die Lastvalue-Abfrage — sie **setzt SQL-History voraus**: mit Elasticsearch als History-Speicher zeigt die Karte Knoten ohne Metriken).
- **Drosselung:** APCu, wo vorhanden, sonst ein schwächerer Fallback pro Sitzung. Wichtig vor allem für den Portscan, der synchron arbeitet — APCu ist deshalb empfohlen, nicht bloß optional.
- **Grenzen:** Item-Pattern min. 3 Nicht-Wildcard-Zeichen / max. 5000 Items · History max. 50 000 Events und 7 Tage · Spark max. 50 hostids · `nt:link`-URL max. 2048 Zeichen, nur http/https.

Sicherheitslücke gefunden? → [SECURITY.md](SECURITY.md) (bitte **nicht** als öffentliches Issue).

### Browser

Aktuelle Chrome, Firefox, Safari, Edge. ES6-Module (kein IE11), `fetch`, CSS `inset`. Mobil: Touch + Long-Press fürs Kontextmenü.

### Bekannte Einschränkungen

- Im History-Mode wird nur Severity zurückgespielt (CPU/Memory/Traffic bleiben live)
- Items-Pivot zeigt nur numerische Items (FLOAT/UINT64)
- Max. 7 Tage History-Range
- Geo-Tab braucht Hosts mit `inventory.location_lat` + `location_lon`
- LLDP-Kanten brauchen Nachbar-Items per SNMP → [LLDP-SETUP.md](docs/LLDP-SETUP.md)
- **Plan**-Tab — Luftbild oder Grundriss hinter die Karte legen und Geräte per Drag platzieren → [PLAN-SETUP.md](docs/PLAN-SETUP.md) (das Bild liegt in Zabbix' eigenem Bild-Store; Positionen je Ansicht gespeichert)
- **VLAN**-Ansicht — ein 802.1Q-VLAN wählen und alles dimmen, was nicht darauf liegt → [VLAN-SETUP.md](docs/VLAN-SETUP.md) (Standard-Q-BRIDGE-MIB; Switch vorher mit `nt-vlan-probe.sh` proben — MikroTik/TP-Link halten VLANs in einer privaten MIB)
- Zabbix 7.0+ für Proxy-Group-Info (in 6.x leer)
- Alles läuft auf **7.0 LTS, 7.4 und 8.0** — die Widgets eingeschlossen; 7.x auf 7.0.30 nachgeprüft, 8.0 auf 8.0.0rc1 verifiziert

### Feedback & Mitmachen

- **Bug gefunden?** → [Issue anlegen](https://github.com/linuser/zabbix-network-topology/issues). Bitte Zabbix-Version, PHP-Version und bei fehlenden Kanten den SNMP-Vendor angeben.
- **Patch beisteuern?** → [CONTRIBUTING.md](CONTRIBUTING.md) — dort stehen die acht Regeln, die die CI hart erzwingt.
- **Sicherheitslücke?** → [SECURITY.md](SECURITY.md), vertraulich per Mail.

### Dank

**[@christos-diamantis](https://github.com/christos-diamantis)** hat einen
großen Teil von 5.1.1 und 5.2.0 geprägt — den `walk[]`-Umbau des
LLDP-Templates, den Host-plus-Hop-Radius samt Fokus-Modus und die Farbskala,
die dem Modus folgt und sich einstellen lässt. Er testet an echter Hardware
(FortiGate, MikroTik, Huawei) und schickt zur Meldung gleich den Patch. Mehrere
der Fehler, die er gefunden hat, standen seit dem Tag im Modul, an dem der Code
geschrieben wurde.

---

## Architecture / Architektur

```
network_topology/
├── manifest.json              module manifest, 18 actions / Modul-Manifest
├── Module.php                 menu registration / Menü-Eintrag
├── views/
│   └── network.topology.view.php   HTML container + JS loader
├── actions/                        18 registered actions + 2 shared classes
│   ├── NetworkTopologyView.php                  renders the page (layout.htmlpage)
│   ├── NetworkTopologyData.php                  nodes + edges + traffic + LLDP/CDP + health
│   ├── NetworkTopologyHistory.php               trigger events for a time window
│   ├── NetworkTopologyItems.php                 item pivot (wildcard pattern)
│   ├── NetworkTopologyItemHistory.php           batch sparklines for the pivot
│   ├── NetworkTopologyItemCount.php             live autocomplete count
│   ├── NetworkTopologySpark.php                 CPU/ping history for tooltips
│   ├── NetworkTopologyDiscoverPatterns.php      preset pattern suggestions
│   ├── NetworkTopologyCompliance.php            per-host compliance checks (admin)
│   ├── NetworkTopologyDiag.php                  backend telemetry (super admin)
│   ├── NetworkTopologyCapacityForecast.php      link capacity forecast (trends)
│   ├── NetworkTopologyResourceForecast.php      CPU/memory forecast (trends)
│   ├── NetworkTopologyHealthHistory.php         health score history (trapper items)
│   ├── NetworkTopologyMaintenance.php           one-time maintenance (WRITE, admin)
│   ├── NetworkTopologyLinks.php                 manual edges (WRITE, shared = super admin)
│   ├── NetworkTopologyPositions.php             map layout (WRITE, shared = super admin)
│   ├── NetworkTopologyPortScan.php              port probe on click (WRITE-ish: network side effect)
│   ├── NetworkTopologyScales.php                link colour scales (WRITE, shared = super admin)
│   ├── NetworkTopologyController.php            base class, not an action: CSRF, throttling, JSON
│   └── NtCache.php                              helper, not an action: topology baseline cache (APCu)
├── topology/                       ColorScales · HopScope · HostMetadata · HostTagParser · LldpEdgeBuilder
│                                   ManualLinks · MetricExtractor · NodeBuilder · NodePositions · ProblemLoader
│                                   Revision · SharedLayerFilter · TopoDiff
└── assets/
    ├── css/network-topology.css
    └── js/
        ├── network-topology.js     main: tab switching, init, refresh loop
        └── modules/                53 ES modules + 2 language files
```

Key frontend modules: `build-elements.js` (Cytoscape node/edge builder) · `render-tech.js` / `render-mgmt.js` / `render-table.js` / `render-geo.js` (the four views) · `items-pivot.js` (pivot table) · `whatif.js` + `root-cause.js` (failure simulation) · `traffic.js` (weathermap) · `aggregation.js` (group view) · `query.js` (table query language) · `storage.js` (user-scoped localStorage) · `utils.js` (`esc()`, formatters) · `i18n.js` + `i18n/{de,en}.js`.

## License / Lizenz

**AGPL-3.0-or-later** — © 2026 PlaNet Fox / Alexander Fox. Full text / Volltext: [LICENSE](LICENSE).

This module is a derivative work of the Zabbix frontend — it extends Zabbix classes (`CController` and others) and runs in the same process. Zabbix 7 is AGPL-3.0, so the combined work is AGPL-3.0 as well: use, share and modify freely — but anyone who provides it (including as a network service) must make the source, including their own changes, available under AGPL-3.0.

*Dieses Modul ist ein abgeleitetes Werk des Zabbix-Frontends — es leitet von Zabbix-Klassen (`CController` u. a.) ab und läuft im selben Prozess. Zabbix 7 steht unter der AGPL-3.0; das kombinierte Werk unterliegt daher ebenfalls der AGPL-3.0. Kurz: nutzen, weitergeben und ändern erlaubt — wer es (auch als Netzwerk-Dienst) bereitstellt, muss den Quellcode inkl. eigener Änderungen unter AGPL-3.0 verfügbar machen.*

Bundled third-party components / mitgelieferte Fremdkomponenten (Cytoscape.js — MIT, Leaflet 1.9.4 — BSD-2-Clause): [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

## Author / Autor

PlaNet Fox / Alexander Fox — <mail@zabfox.de> · [zabfox.de](https://zabfox.de)
