# Topology history setup — Network Topology for Zabbix

How the module answers **"how was the network wired yesterday at 14:00 — and
what changed since?"**, and the one Zabbix item plus cron job that make it work.

*[← Documentation index](README.md)*

> This is new and opt-in. Without the item and cron job below, the history
> slider simply has no topology layer and says so — nothing else in the module
> changes.

---

## The mental model

The module already diffs the live topology against the last poll and toasts
"link A ↔ B appeared / vanished". That baseline lives in the PHP cache (APCu)
and is **ephemeral** — a php-fpm restart wipes it, and it only ever holds the
*last* state. It cannot answer a question about the past.

The fix is to persist a **full snapshot** of the edges on a schedule, in a place
built for time series: a Zabbix **trapper item**. A small cron job polls the
module as a monitoring user, asks for a compact snapshot, and pushes it. The
item's **history retention** then decides how far back you can travel.

Reading back, the module decodes the snapshot nearest your chosen time **T** and
the most recent one, diffs them, and highlights on the map what is gone since T
(as ghosts) and what is new (highlighted). The diff itself is the same tested
code that drives the live change toasts.

**The snapshot stores host *labels*.** When you travel, the module re-checks
every host against *your* permissions and drops anything you may no longer see —
so the history can never leak a name the live map would hide.

---

## The one item

> **Easiest:** link the template **`NT Topology Change`**
> (`templates/nt_topology_change_template.yaml`) to the host that owns the
> sender's trapper items. It already carries the change-count and change-text
> items; this release adds the snapshot item to it. The table is here for when
> you add it by hand.

Add this trapper item to the host the sender pushes to (`SENDER_HOST`):

| Field | Value |
| --- | --- |
| Type | Zabbix trapper |
| Key | `nt.topo.snapshot` |
| Type of information | Text |
| History | `30d` *(= how far back the slider can travel; tune to taste)* |
| Trends | `0` *(text has no trends)* |

The value is a compact edge snapshot, gzip-compressed and base64-encoded, with
an `ntsnap1:` version marker. You never read it by hand.

---

## The cron job

The same sender that already feeds `nt.topo.changes` now also pushes the
snapshot — one `&snapshot=1` on the poll. If you already run
`tools/topo-change-sender.sh`, **there is nothing new to install**: pull this
release and the next run starts filling the item.

A fresh setup, every two minutes, as a dedicated monitoring user (a plain
**User** role with read access to the host groups is enough):

```cron
*/2 * * * * ZBX_URL=https://zabbix.example.com ZBX_USER=nt-topo-monitor \
  ZBX_PASS=... GROUPIDS=24,25 SENDER_HOST='Zabbix server' \
  /opt/nt-tools/topo-change-sender.sh >/dev/null 2>&1
```

> **Use a dedicated monitoring user.** The live change-baseline is user-scoped;
> a shared account would scramble it against UI sessions. See the comments at
> the top of `tools/topo-change-sender.sh`.
>
> A plain **User** role is enough for the history, change-count and health
> pushes. The **blind-spot** KPI is the one exception — it reads proxy state,
> which Zabbix restricts to Super admins, so that one feature needs a
> super-admin sender. See [BLIND-SPOT-SETUP.md](BLIND-SPOT-SETUP.md).

The snapshot push is best-effort: if the item is missing, that one push fails
and is logged, and the change-count / health pushes carry on regardless.

---

## Using it

Open the history slider (the clock toggle on the toolbar) with a host-group
selection. Where snapshots exist in the window, the slider shows markers. Drag
to a marker: the map highlights links that existed then but are gone now, and
links that are new since then, with a short "changes at T" summary.

---

## Limitations (by design)

- **Resolution = cron interval.** "Now" on the slider is the most recent
  snapshot, not the live graph — a few minutes of lag, which is fine for a
  history view.
- **Group selection only.** Time-travel pairs with a host-group selection, like
  the severity slider. The host + hops focus mode has no topology history yet.
- **Very large networks.** A snapshot is capped (4000 edges) with a `truncated`
  flag rather than silently cut. gzip keeps a 2000-edge net to a few KB; if you
  run larger, measure the item's history size before raising retention.
