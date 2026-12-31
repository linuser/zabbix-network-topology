# Presence & IP-conflict alerting setup — Network Topology for Zabbix

Turn the switches' own FDB and ARP tables into **events**: Zabbix fires when a
device **moves** to a different port, is **re-addressed**, or — the headline —
when **two devices claim one IP** (an address conflict that breaks connectivity
for both), instead of someone noticing by hand.

*[← Documentation index](README.md)*

> This is new and opt-in. Without the template and cron job below, nothing
> changes.

---

## The mental model

The module already resolves MACs to switch ports (the [MAC/IP finder](FDB-SETUP.md))
from each switch's forwarding database (FDB) and ARP table. This feature adds
the **time axis**: it takes that same picture each poll and diffs it against the
last one. Four signals come out, pushed as trapper items a trigger can watch:

| Item | Meaning |
| --- | --- |
| `nt.presence.conflicts` | IPs **right now** claimed by two or more MACs, **within one host group** |
| `nt.presence.moved` | MACs that changed access port or switch since the last poll |
| `nt.presence.ip_changed` | MACs whose IP changed since the last poll |
| `nt.presence.new` | newly seen MACs since the last poll (metric only, see below) |
| `nt.presence.text` | human-readable list of all of the above |

### Why the IP conflict is scoped to a host group

An IP conflict only means something **inside one broadcast domain**. The same
private address (`10.0.0.10`) sits at dozens of customer sites perfectly
legitimately — compared across sites, every site would be a permanent false
alarm. So a conflict is only raised when two MACs claim one IP **within the same
host group**. The group of the **ARP-reporting router** defines that domain:
that is the box that actually saw both claims on one wire.

---

## No super admin needed

This feature reads only host, item and host-group data — **a plain read-only
User-type account with read access to the host groups is enough.** It does not
touch `proxy.get`. (It therefore needs *less* than [blind-spot
alerting](BLIND-SPOT-SETUP.md), which requires a Super admin; when presence
rides the shared sender below it simply inherits whatever user that runs as.)

> **A dedicated monitoring user is used all the same.** The diff baseline is
> held in APCu and is **user-scoped** — a user shared with interactive UI
> sessions would scramble its own baseline between polls, and every poll would
> look like the whole network just changed. The shared sender already runs as a
> dedicated user. MACs and IPs are customer data and the pushed
> `nt.presence.text` lands only in this instance's own history.

---

## The template

Import and link **`NT Presence`** (`templates/nt_presence_template.yaml`) to the
host that owns the sender's trapper items (`SENDER_HOST`, e.g. the `Zabbix
server` host). It carries the five items above and three triggers:

- **HIGH** — `last(/NT Presence/nt.presence.conflicts) > 0` — *"IP conflict
  detected: N address(es)"*.
- **WARNING** — `last(/NT Presence/nt.presence.moved) > 0` — a device changed
  port/switch (a replug, or a roam).
- **INFORMATION** — `last(/NT Presence/nt.presence.ip_changed) > 0` — a MAC is
  seen with a different IP.

`nt.presence.new` has **no trigger** by default: on a DHCP client network new
MACs appear every poll, so a "new device" alert would be noise. It is kept as a
metric for graphing; add a trigger yourself if your network is stable enough to
want one. The triggers do not false-fire on a data-less item.

---

## The sender — no new cron

Presence does **not** add a sender or a cron of its own. It rides on the
existing `tools/topo-change-sender.sh` — the same one that already feeds
`nt.topo.changes`, `nt.health.score`, `nt.blind.*` and `nt.topo.snapshot`. That
one cron job logs in once and, in the same session, also polls the presence
action and pushes `nt.presence.*`. One login, one cron, one env file for all NT
trapper metrics — on purpose, to avoid a separate cron per feature.

So if you already run the change-sender (see
[TOPO-HISTORY-SETUP.md](TOPO-HISTORY-SETUP.md) /
[BLIND-SPOT-SETUP.md](BLIND-SPOT-SETUP.md)), there is **nothing new to install
for the sender** — only import and link the `NT Presence` template above, and
the next run starts pushing. The presence push is best-effort (`|| true`): if
the template is not linked, only its own push is skipped, the rest carry on.

If you do **not** run the change-sender yet, set it up once per those guides
(root-owned `0600` env file with `ZBX_URL`/`ZBX_USER`/`ZBX_PASS`/`GROUPIDS`/
`SENDER_HOST`, one `*/5 * * * *` cron line). Presence then comes along for free.

### `GROUPIDS`

Presence uses the **same** `GROUPIDS` as the shared sender — the groups whose
switches/routers carry the FDB/ARP items. Because the conflict is group-local,
that selection also defines the broadcast domains compared. There is no separate
presence scope to configure.

---

## Verifying

Run the shared sender once by hand as root and read the `presence:` part of its
summary line:

```bash
sudo bash -c 'set -a; . /etc/nt-topo-sender.env; set +a; /opt/nt-tools/topo-change-sender.sh'
# topo-changes: 0 (-) · health: 74/55 · blind: 4h/1s · snapshot: ok · presence: 1c/0m/0i/3n
```

`presence: 1c/0m/0i/3n` = one conflict, zero moved, zero ip-changed, three new.

The **first run reports no** moves/new/ip-changes (there is no previous poll to
diff against) **but does report conflicts** — a conflict is a present-state
read, not a diff. Then check *Monitoring → Latest data* on `SENDER_HOST`, filter
`nt.presence` — the items should carry a value and `nt.presence.text` the
detail.

---

## Limitations (by design)

- **Resolution = cron interval.** A move/conflict is seen at the next poll.
- **`new` is noisy on client networks** and carries no trigger by default.
- **Conflict needs both MACs placeable.** Both addresses must appear in a polled
  router's ARP table for the conflict to be seen.
- **One IP per MAC in v1.** A MAC with several IPs keeps the most recent one for
  the diff; multi-homed hosts are not fully tracked yet.
- **Split-group devices and `new`.** When a device's access switch and its
  ARP-reporting router sit in different host groups, it is tracked once per group
  (its conflict scope is still correct — only the router's group has the IP). If
  ARP drops that IP for a single poll, the device can show up once in
  `nt.presence.new`. Harmless in practice: `new` carries no trigger by default.
- **Group, not VLAN.** The conflict domain is the host group, not the 802.1Q
  VLAN — the FDB VLAN tag is too patchy to rely on. The host group is the
  dependable boundary.
