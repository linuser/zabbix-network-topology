# Chokepoints & redundancy (SPOF) — Network Topology for Zabbix

How the module shows **where your network has no redundancy** — the single
devices and single links whose failure would cut part of the network off — read
straight from the cable graph it already has. There is **nothing to set up**.

*[← Documentation index](README.md)*

> Needs no template, no tags, no sender. SPOF and Resilience are pure graph
> analysis of the LLDP/CDP cabling the map already measured. Turn them on under
> **Layers → Analysis overlays**; turn them off and nothing else changes.

---

## The mental model

The map already knows the **cable graph** from LLDP/CDP. Rings (see
**[STP-SETUP.md](STP-SETUP.md)**) find the **cycles** in that graph — that is
redundancy. SPOF answers the opposite question: **where is the redundancy
missing?** Two shapes of answer, on the same graph:

1. **Chokepoint nodes** — *articulation points*. A node whose removal splits the
   graph into pieces. If it fails, the devices behind it lose every path to the
   rest of the network. The star switch with ten servers hanging off it is the
   classic one.
2. **Links with no backup** — *bridges*. A cable that lies on **no** cycle; its
   loss alone separates the graph. (The same Tarjan bridge search that `rings.js`
   runs internally to tell ring edges from non-ring edges — here the bridge
   itself is the result.)

Two toolbar overlays present this: **⚠ SPOF** marks the chokepoints and backup-less
links; **🛡 Resilience** rolls the same analysis up into a per-device
green/amber/red traffic-light.

---

## What gets flagged — and the honesty rule

In a pure **tree** (no redundancy at all), *every* cable is a bridge and *every*
inner node is an articulation point. That is technically true but useless as a
hint — it would just light up the whole map. So the module applies a threshold:

- A chokepoint node is flagged only when its failure strands **≥ 2** hosts from
  the main part. A leaf is never an articulation point; the chain A—B—leaf (where
  B cuts off only one leaf) is not flagged.
- A backup-less link is flagged only when removing it strands **≥ 2** hosts on
  the smaller side. A single-homed end device having exactly one path is expected,
  not an insight, so its leaf cable is left unmarked.

The value is on networks that **have** redundancy: SPOF shows **where it is
missing**. On a completely unredundant network, *"everything is one path"* is the
honest — if unsurprising — answer, which is exactly why the threshold exists
rather than a flood of warnings.

**Only measured physical cables count.** A cable here means an LLDP/CDP edge
(`isLLDP`), which covers LLDP and CDP. FDB-derived, manual, hosting, ghost,
bundle and VPN edges are **not** counted — treating a guessed or logical link as
"redundancy" would be dishonest. Parallel links between the same pair (a LAG)
collapse to **one** logical pair: a LAG is precisely *not* a bridge (there are
two cables), and without the collapse the analysis would mistake it for a ring.

---

## Reading the map — ⚠ SPOF

Turn on **Layers → Analysis overlays → ⚠ SPOF**. Nothing re-renders; the existing
elements just get styling:

| What | Shown as |
|---|---|
| Chokepoint node | orange halo around the node |
| Backup-less link | orange halo on the cable edge |
| KPI row | **SPOF nodes** (*failure splits the network*) and **SPOF links** (*link with no backup*), with counts |
| Node detail panel | a badge **"SPOF — n hosts cut off"** |
| Edge tooltip | *"Bridge: no alternate path. If this link fails, n hosts lose their way to the rest."* |

So a tree-plus-core network typically shows the **one** core switch as a SPOF node
and **0** SPOF links (each leaf cable strands only one host, below the threshold) —
the correct, quiet read.

---

## The resilience traffic-light — 🛡 Resilience

Turn on **Layers → Analysis overlays → 🛡 Resilience** for a per-device verdict
*"how well does it survive the loss of a neighbour or a link?"*:

| Colour | Meaning |
|---|---|
| **green** | redundant — the device sits on a ring (an alternate path exists) |
| **amber** | single-homed — exactly one path, no alternate |
| **red** | chokepoint — its own failure cuts off **≥ 2** hosts (a SPOF node) |

It fuses **SPOF, rings, uplink count and switch-stack** into one marker, purely
from the measured LLDP/CDP cabling — no new data source. The KPI row adds
**Chokepoints** and **Single-homed** counts, and the node detail panel shows the
matching badge.

> **A switch stack is noted, but does not turn a single-homed device green.** A
> stack (see **[STACK-SETUP.md](STACK-SETUP.md)**) protects against the failure of
> one *member*, and that appears as an extra line in the reasoning — but it does
> not create a second *path*. A stack with one uplink is still single-homed on
> that uplink, so it stays amber.

On a tree network without redundancy, *"almost everything is amber/red"* is the
honest answer — the same honesty rule as above, now per device.

---

## What it is *not*

- **Not a live reachability check.** SPOF is about the **shape** of the cabling —
  it marks where a failure *would* hurt, from the graph alone, whether or not
  anything is down right now. To reason about an *actual* outage — which offline
  host is the cause and which are only downstream of it, or to simulate "what if I
  reboot this switch?" — use **Root cause** and the right-click failure
  simulation (both under the analysis tools), not this overlay.
- **Not a new metric.** It reads the cabling the map already has. A device with no
  LLDP/CDP neighbours (an island) is simply not part of the connected graph and is
  never flagged.

Everything here is read-only analysis: turning the overlays on or off changes only
what is drawn, never the topology or any Zabbix data.
