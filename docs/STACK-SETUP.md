# Switch-stack setup — Network Topology for Zabbix

How the module shows a **switch stack** — a "×N" badge on the node that tells you
how many physical units sit behind one logical switch — and the one template you
add to make it work.

*[← Documentation index](README.md)*

**🇬🇧 English**

> This is opt-in and additive. Without the template below a stacked switch still
> draws correctly as one node — it just shows no member count. A non-stacked
> switch never gets a badge.

---

## What it shows

A stack (Cisco StackWise / StackWise-Virtual / VSS, Juniper Virtual Chassis,
Aruba VSF, …) joins the network as **one** device — one management IP, one LLDP
chassis ID — so the map already draws it as a single node. What was missing is
the number behind it. With this template the node gains:

- **A "×N" badge** (bottom-right of the node) where N is the number of stack
  members. The detail panel spells it out: *"Stack: 4 members"*.
- **A failed member.** When a unit reports `disabled`, the badge turns **amber**
  and the panel adds *"1 down"*.

What it does **not** show: **which** unit is the master. That role is not in any
standard OID — every vendor keeps it in its own MIB (Cisco `cswSwitchRole` and
so on) — so it is deliberately not collected here.

A single switch, or a **modular chassis** with line cards (one chassis, many
modules), gets **no** badge: only two or more physical chassis units count as a
stack.

---

## The template

Import **`templates/nt_stack_snmp.yaml`** (*Data collection → Templates →
Import*) and link **“NT Switch Stack by SNMP”** to your stacked switches. One
SNMP-agent walk item, over the standard **ENTITY-MIB (RFC 6933)** and the
optional **ENTITY-STATE-MIB (RFC 4268)** — no external collector.

| What | Key | Source OID | Feeds |
|---|---|---|---|
| Entity table (walk) | `nt.stack.walk` | `entPhysicalClass` + `entStateOper` | member **count** (chassis entries) + **failed** member (disabled) |

**Macro** (sensible default, override per host if needed):

| Macro | Default | Meaning |
|---|---|---|
| `{$NT.STACK.INTERVAL}` | `1h` | poll interval of the stack table (membership changes very rarely — a unit is added, removed or fails — so an hour is plenty) |

---

## What your switch needs to serve

- **`entPhysicalClass` (1.3.6.1.2.1.47.1.1.1.1.5)** — the one required column.
  Every unit of a stack reports class `chassis(3)`; a single switch reports
  exactly one. The module counts the `chassis(3)` entries: two or more ⇒ a stack
  of that many. Almost every managed switch serves `entPhysicalTable`.
- **`entStateOper` (1.3.6.1.2.1.131.1.1.1.2)** — **optional**. Where the switch
  serves it, a member whose operational state is `disabled(2)` is counted as
  down; where it does not, the badge simply shows the member count with no state
  (never a false "all good").

---

## Summary

- Import `nt_stack_snmp.yaml`, link **NT Switch Stack by SNMP** to stacked
  switches.
- Standards-based (ENTITY-MIB RFC 6933; ENTITY-STATE-MIB RFC 4268 for the state).
- The node gains a **×N** badge; amber + *"n down"* when a member fails.
- The master unit is vendor-specific and not shown. A single or modular switch
  gets no badge.
