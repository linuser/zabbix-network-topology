# Sharing a layout — who may edit the map everyone sees

How a layout that one person arranged becomes the **shared** map, and why that
hand-off goes through a file rather than a per-role permission in the module.

*[← Documentation index](README.md)*

> Nothing here is opt-in to switch on — the export/import buttons are already in
> the toolbar. This guide explains the **workflow** and the permission boundary
> behind it.

---

## Two layers, two writers

The map stores positions, manual links, link-colour scales and the Plan-view
background on **two** layers:

- **Personal** — your own arrangement, kept in your Zabbix profile (`CProfile`).
  **Anyone who may edit the map (Zabbix *Admin* and up) can write their own.**
- **Shared** — *the* map, the one every user sees, kept in the module's
  configuration (`module.config`). **Only a Super Admin can write it.**

That Super-Admin-only rule on the shared layer is **not** a choice the module
makes — it is Zabbix's own. Writing `module.config` goes through the
`module.update` API, and Zabbix restricts that API to Super Admin at the server.
The module relies on this rather than re-checking it (see `NodePositions.php`).

## The question this raises

> "We have a network admin who is *not* a Super Admin but knows the topology
> best. Can they maintain the shared map?"

Directly, no — the `module.update` API would reject their write whatever the
module did. But the **thing you actually want** — their good layout becoming the
shared map — has a clean path that crosses no permission boundary.

## The hand-off

1. **The admin arranges the map** in their **personal** layer (drag nodes, add
   manual links, pin, annotate). They may do this today — a personal write only
   touches their own profile.
2. **They export it.** The **⬇ "Save layout to a file"** button in the layout
   toolbar downloads a JSON file (positions, pins, notes, links). Exporting reads
   only their own layer — it changes nothing shared.
3. **They hand the file to a Super Admin** (any channel — it is just a file).
4. **The Super Admin imports it.** The **⬆ "Import layout from a file"** button
   reads the file and, because they *are* a Super Admin, offers to apply it to
   the **shared** map after an explicit confirm ("…will then apply to ALL
   users"). For anyone else the same button imports into their personal layer.

The import **merges, it never replaces** — positions overlay per node, links are
unioned, pins and notes merge. A partial file can therefore never delete anyone's
existing work; the merge is the whole reason the old replace-based import was
removed. (A non–Super-Admin can still use import freely — it just lands in their
personal layer.)

## Why not a role/allowlist inside the module

It is tempting to add a module setting — "these user groups may also write the
shared map" — and gate the save on it. It cannot work, and the reason is worth
writing down so it is not proposed again:

- The shared layer lives in `module.config`. The only way to write it is the
  `module.update` API, which **Zabbix allows to Super Admin only**. An allowlist
  in front of that write is security theatre: the API rejects a non–Super-Admin
  regardless of what the module decided.
- Making it genuinely work would mean **relocating the shared store** out of
  `module.config` into something a delegated admin may write (a dedicated host's
  data, say, with normal host-group permissions) — which changes the read *and*
  write path of all four shared keys and the two-layer rule that `ci:layers`
  guards — or **elevating privilege** to write `module.config` on a
  non–Super-Admin's behalf, which crosses a privilege boundary the project does
  not cross.
- The file hand-off above delivers the same outcome within every existing
  boundary: the admin writes only their own profile, the Super Admin writes only
  what Super Admins may write.

So the delegation model is **"arrange and export; a Super Admin reviews and
imports"** — a human approval step exactly where Zabbix already puts the trust
boundary.

---

*See also: [../ROADMAP.md](../ROADMAP.md) → "Erledigt" for the history of this
decision.*
