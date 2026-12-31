# Service focus setup — Network Topology for Zabbix

How the module lets you look at one **business service** (“Webshop”, “Mail
flow”) as a unit on the physical map — the hosts it runs on, the switch that
ties them together, and each host's measurement points — and the two kinds of
tag you add to make it work.

*[← Documentation index](README.md)*

> This is new and opt-in. Without the tags below, nothing changes: a host with
> no `nt:service` tag simply has no service to focus, and the detail panel's
> Service section does not appear.

---

## The mental model

A business service is not a device — it is a handful of hosts that together
deliver something (a web frontend, its database, a load balancer). On the
physical map those hosts are scattered among dozens of others. **Service focus**
puts them — and the switch that connects them — alone on the map, so you see the
service as its operator thinks of it.

Two tags drive it, and they answer two separate questions:

- **Which hosts belong to the service?** → a host tag `nt:service=<label>`.
- **What is the service's health, check by check?** → item tags `nt:check`.

The module never invents membership. It does **not** read the native Zabbix
service tree to decide which hosts belong (that tree only knows hosts with an
open problem, so a healthy service would look empty). Membership is the tag you
set, so the picture is the same whether the service is up or down.

### Host status and service status are shown separately

The detail panel keeps **host reachability** and **service checks** on
different lines on purpose. A host can answer ICMP perfectly while the HTTP
check on it returns 503 — that is exactly the case worth seeing. One ambiguous
coloured dot would hide it; two labelled lines (“Host status: Reachable” above a
red check value) do not.

---

## The host tag (per host in the service)

Add this tag to **every host** that is part of the service — directly on the
host, or in a template you link to them:

| Tag | Value | Meaning |
|---|---|---|
| `nt:service` | `<label>` (free text, e.g. `Webshop`) | This host belongs to the service called `<label>`. |

- **The value is the service label** shown in the picker and the banner. Use the
  same spelling on every member host — matching is case-insensitive, but the
  label shown is the one you typed.
- **A host may carry several `nt:service` tags** (one per service it serves —
  e.g. a shared database). Up to 16 per host are read.
- Hosts with the same label form one service. The reverse map (label → hosts)
  is built in the browser from the loaded graph; no extra API call.

## The item tags (the measurement points)

Tag each item whose last value is a **check result** for the service with:

| Tag | Value | Meaning |
|---|---|---|
| `nt:check` | *(any / empty)* | This item is a service measurement point — show its last value + age in the panel. |

- The tag's **value is ignored** — only its presence marks the item. Tag the
  HTTP status item, the queue-depth item, the certificate-age item … whatever
  tells you the service is doing its job.
- Up to 12 `nt:check` items per host are shown, sorted by name.
- Items are read **read-only through the Zabbix API**, rights-gated: a user sees
  only the hosts and items they are allowed to see.

---

## What you get

1. **In a host's detail panel** — a **Service** section listing the service(s)
   the host belongs to, each with a **Show on map** button, and below it the
   **check results**: the host's reachability on its own line, then each
   `nt:check` item with its last value and age.
2. **Show on map** focuses the map on that service: its member hosts **plus the
   switch that connects them** (any node directly adjacent to two or more of the
   members). A banner names the service and how many hosts are shown.
3. **Clear focus** returns to the full map.
4. **In the Faceplate dashboard widget** — the footer shows a
   `Service: <labels>` line for the host's `nt:service` tags, so a wallboard
   tells you which service a switch serves at a glance. A dashboard widget shows
   one host and does not filter the map, so this is the membership only — the
   focus itself (points 2–3) lives on the map.

The connecting switch is included by a pure rule — a node adjacent to **two or
more** members is drawn, a switch that touches only one member is not, and an
unrelated node is never pulled in. Two members with no common neighbour show
just the two hosts.

> **No new graph, no service edge.** Service focus reuses the existing focus
> mechanism on a new selection source. It draws no “service” link — a line on
> this map is always a cable.

## Picking a service from the toolbar

You do not have to find a member host first. A **Service ▾** menu in the toolbar
lists every `nt:service` on the current map with its member count; click one to
focus it, and **Clear focus** returns to the full map. The menu only appears
when the map carries `nt:service` tags.

## Live service status (optional)

The focus membership is tag-based and works on its own. If you also keep a
**Zabbix IT service** (Services → Services) **named exactly like the `nt:service`
tag value** (case is ignored), the module enriches the view with that service's
real status:

- the **focus banner** shows a status chip (`Status: OK` / `High` / …),
- each service row in a host's **detail panel** shows the same chip.

The status is read live via `service.get` and never changes which hosts are
shown — membership stays with the tags. No matching IT service → **No linked
service** (a muted chip), never a false green “OK”. The status maps as Zabbix
reports it: `-1` → OK, `0` → *Not classified* (a real, unclassified problem — not
“Normal”), `1`–`5` → the problem severity.

---

## Worked example (invented)

Service **`Webshop`** across three hosts, all cabled to one access switch:

| Host | `nt:service` | `nt:check` items |
|---|---|---|
| `web-frontend-01` | `Webshop` | `web.test.rspcode[storefront]`, `net.tcp.service[https]` |
| `web-frontend-02` | `Webshop` | `web.test.rspcode[storefront]` |
| `shop-db-01` | `Webshop` | `pgsql.queries.slow`, `custom.replication.lag` |

Click any of the three → the panel shows **Service: Webshop** and that host's
checks. **Show on map** leaves the three hosts and the switch they share on the
map; everything else drops away. If `web-frontend-01` is reachable but its
`web.test.rspcode[storefront]` is 503, the panel shows **Host status:
Reachable** above a red **503** — the two facts, kept apart.
