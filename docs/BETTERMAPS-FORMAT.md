# Better Maps export — format contract

Network Topology can export the discovered map as a **Better Maps (Maps+)**
document, so a site found automatically via LLDP/CDP/SNMP can be handed to
[julien-penassou/zabbix-bettermap](https://github.com/julien-penassou/zabbix-bettermap)
(AGPL) — a manual, draw.io-style map editor — instead of being laid out there
by hand.

This file pins the format our export writes and Better Maps' import reads. It
is deliberately **our side of the contract**, read from Better Maps' public
code; the exporter lives in `assets/js/modules/bettermap-export.js` and
`ci:frontend` checks the output against it.

## Scope today

This is the **export** only — a one-way snapshot. You export the current map,
create a new map in Maps+, and use *Import JSON*. Re-exporting produces a fresh
file; it does **not** merge into a hand-arranged map (that is the future *sync*,
which will write through Better Maps' own `MapSave` action). The export asks
nothing of Better Maps' code — it just writes the JSON its importer already
reads.

## Document shape

A Better Maps document is a JSON object:

```json
{ "nodes": [ … ], "links": [ … ], "settings": { … } }
```

On import, Better Maps' `normalizeDoc` merges each node over its own defaults
and **keeps unknown fields**, so extra keys (our `source` marker) survive a
round-trip. Unknown keys at the **top level** of the document are dropped, so
the format version rides inside the node marker, not at the top.

### Node

| Field      | What we write                                                        |
|------------|----------------------------------------------------------------------|
| `id`       | The Cytoscape node id (numeric Zabbix hostid, or a synthetic id).    |
| `type`     | Always `"host"`.                                                     |
| `x`, `y`   | Current layout position, rounded to integers.                        |
| `hostid`   | The numeric Zabbix hostid — **empty string** for ghosts and the internet node (only a real host can carry live status). |
| `hostname` | `data.host` (falls back to label), control chars stripped.           |
| `label`    | `data.label` (falls back to host), control chars stripped.           |
| `icon`     | A Better Maps icon name (see below).                                 |
| `source`   | `{ "type": "nt", "v": <NT_BM_FORMAT>, "ghost": <bool> }` — our provenance marker. |

Missing fields Better Maps fills itself (`w`, `h`, `shape`, …); we leave them out.

Group aggregates (`[!isGroup]`) are **excluded** — they are a view of the map,
not a device. Ghost nodes (LLDP/CDP neighbours with no Zabbix host) are **kept**:
they are real devices on the wire, just without a hostid.

### Link

| Field            | What we write                                                   |
|------------------|-----------------------------------------------------------------|
| `id`             | `"l0"`, `"l1"`, … (sequential).                                 |
| `from`, `to`     | Node ids; both must exist as nodes or Better Maps drops the link. |
| `label`          | LLDP port names, e.g. `"Gi1/0/1 ↔ eth2"` (one side → just that side). |

> **Caveat:** Better Maps' `fromPort`/`toPort` are draw.io **anchor points**
> (fixed connection points), **not** port names. Port names go in `label`.
> We leave `fromPort`/`toPort` at their default.

Links to excluded nodes (group aggregates) and self-loops are omitted.

### Settings

We write Better Maps' own `MAP_DEFAULTS` so the map looks sensible without
manual tweaking: `grid`, `snap`, `gridSize`, `background`, `refresh`,
`linkStyle: "curve"`, `labelPos: "bottom"`.

## Icon set

Better Maps ships a fixed icon set:

```
server  switch  router  firewall  cloud  database  vm  storage
pc  camera  ups  group  generic  antenna  printer  phone  ap
```

`ICON_MAP` in `bettermap-export.js` maps every NT device type (`TYPE_ICON` in
`icons.js`) onto one of these, with `server` as the fallback. `ci:frontend`
asserts that **every** `TYPE_ICON` type has an entry, so a newly added type
cannot silently fall back to `server`.

## Format version and drift

`NT_BM_FORMAT` (an exported constant in `bettermap-export.js`) is the version
of this contract. It rides as `source.v` on every node. Bump it when the shape
changes, and record the change here.

| Version | Change                                                      |
|---------|-------------------------------------------------------------|
| 1       | Initial export: nodes with position/icon, LLDP links, `source` marker. |

We build against a **pinned, tested** Better Maps release and mirror that ZIP.
If a future Better Maps release changes `normalizeDoc`, its icon set, or the
`MapSave` contract, the `ci:frontend` shape assertions and the mirrored ZIP are
the trip-wire — fix the exporter and bump `NT_BM_FORMAT` rather than letting the
import silently drop nodes or links.
