# Blind-spot alerting setup — Network Topology for Zabbix

How the map's **"Vantage / blind spot"** view becomes an **alert**: Zabbix fires
when a whole site goes dark *from the central server* because the proxy that
monitors it is offline — instead of someone having to open the map to notice.

*[← Documentation index](README.md)*

> This is new and opt-in. Without the template and cron job below, nothing
> changes — the blind-spot view stays a map-only layer you open by hand.

---

## The mental model

A host is a **blind spot** when the Zabbix **proxy** that monitors it is offline:
from the central server the host is unreachable, while it may be perfectly
healthy on-site. The module already shows this on the map (the *Vantage / blind
spot* layer colours each host by its monitoring direction and rings the blind
ones). This guide turns that same signal into two trapper items a trigger can
watch:

| Item | Meaning |
| --- | --- |
| `nt.blind.hosts` | number of hosts whose monitoring proxy is offline |
| `nt.blind.sites` | number of distinct offline proxies/directions they sit behind |

The point is to **distinguish a site outage from a broken path to it**. One
offline proxy with twelve hosts behind it is one alert ("this site is blind"),
not twelve "host down" alerts.

---

## ⚠️ The sender must run as a **Super admin**

This is the one non-obvious part, and it is different from every other
sender-fed feature.

The blind-spot count is derived from Zabbix **proxy state** — whether each proxy
is online, read via the `proxy.get` API. **`proxy.get` is restricted to the
Super admin user type.** There is no role permission that grants proxy
visibility to a User- or Admin-type account.

So the monitoring user the sender logs in as **must be a Super admin**. With a
lesser (read-only) user the data action returns no proxy information and the
blind-spot count is **always 0** — the login succeeds, health and change-count
still push, but the blind items never move. If your `nt.blind.*` items stay at
zero while a proxy really is down, this is why.

> **Why a super-admin credential here is acceptable.** The sender only *reads*
> (it logs in, polls one action, pushes via `zabbix_sender`) — it never writes
> config. Keep its password in a **root-owned `0600` file on the Zabbix server
> host itself** (below). On that box `root` already has full control of Zabbix
> (database, config), so a super-admin login stored there grants an attacker
> nothing `root` on that host would not already have. An API **token** does not
> help: a token inherits its user's type, and a non-super-admin token cannot see
> proxies either.

The history/health/change-count pushes (see
[TOPO-HISTORY-SETUP.md](TOPO-HISTORY-SETUP.md)) do **not** need this — a plain
read-only user is enough for those. Only the blind-spot columns need the
super-admin.

---

## The template

Link **`NT Blind Spots`** (`templates/nt_blind_spot_template.yaml`) to the host
that owns the sender's trapper items (`SENDER_HOST`, e.g. the `Zabbix server`
host). It carries:

- the two trapper items above (`UNSIGNED`, 90-day history), and
- a **HIGH** trigger: `last(/NT Blind Spots/nt.blind.sites) > 0`
  — *"Topology blind spot: N proxy direction(s) offline"*.

The items receive no data until the sender pushes, and the trigger does not
false-fire on a data-less item (`last()` on an item with no data does not
evaluate to `> 0`).

---

## The sender + cron

The blind-spot counts ride on the **same** `tools/topo-change-sender.sh` that
feeds `nt.topo.changes` and `nt.health.score`. If you already run it, there is
no new script — only the super-admin user and the template above.

Keep the login out of the cron line in a root-owned `0600` env file on the
Zabbix server host:

```bash
# /etc/nt-topo-sender.env   (root:root, chmod 600)
export ZBX_URL="https://zabbix.example.com"
export ZBX_USER="nt-topo-admin"          # a Super admin monitoring user — see above
export ZBX_PASS="…"                      # its password; this file is the only place it lives
export GROUPIDS="12,13,14"               # the SITE groups whose hosts sit behind proxies
export SENDER_HOST="Zabbix server"       # the host that owns the nt.blind.* items
export SENDER_CONF="/etc/zabbix/zabbix_agentd.conf"
```

```cron
*/5 * * * * root set -a; . /etc/nt-topo-sender.env; set +a; \
  /opt/nt-tools/topo-change-sender.sh >/dev/null 2>&1
```

The push is best-effort (`|| true`): a missing item fails only its own push and
is logged; the other pushes carry on.

### Choosing `GROUPIDS`

`GROUPIDS` is the host-group selection the sender polls — and it decides **which
sites are watched for blindness**. A proxy outage can only raise a blind-spot
alert for hosts that are *in the polled groups*. Set it to the **site/location
groups whose hosts are monitored through a proxy** (a central site monitored
directly by the server has no blind spots to find). Leave out a group and an
outage there goes unseen; include a group whose proxy is deliberately/long-term
offline and you get a standing HIGH alert for it — which may be exactly right,
or may be noise you want to exclude.

---

## Verifying

Run the sender once by hand as root and read its summary line:

```bash
sudo bash -c 'set -a; . /etc/nt-topo-sender.env; set +a; /opt/nt-tools/topo-change-sender.sh'
# topo-changes: 0 (-) · health: 74/55 · blind: 4h/1s · snapshot: -
```

`blind: 4h/1s` means four blind hosts behind one offline proxy direction — the
feature working end to end. `blind: -h/-s` (dashes) means the data action
returned no proxy/blind info: almost always the sender user is **not** a Super
admin (see the warning above), or the login failed (a wrong password in the env
file logs in as an unauthenticated session and every poll then 404s).

Then check *Monitoring → Latest data* on `SENDER_HOST`, filter `nt.blind` — the
two items should carry a value, and the trigger reflects `nt.blind.sites`.

---

## Limitations (by design)

- **Resolution = cron interval.** The count is as fresh as the last sender run.
- **Super admin required** for the blind columns (see above) — the single
  biggest gotcha. The other sender items do not need it.
- **`GROUPIDS` scope.** Only the polled groups are watched; a blind spot in an
  un-polled group is not counted.
