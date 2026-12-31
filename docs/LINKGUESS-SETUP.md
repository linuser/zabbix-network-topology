# Link-state correlation setup — Network Topology for Zabbix

Guess a **switch-to-switch cable that LLDP/CDP never reports** — a dumb switch,
a media converter, a vendor that stays silent — by noticing that two ports carry
the *same traffic*: what one sends, the other receives, in matching volume, over
time. The map can then offer a **dotted "guess" edge** you confirm or dismiss.

*[← Documentation index](README.md)*

> This is new, opt-in, and deliberately conservative. Without the item and the
> sender step below, nothing changes and the map shows no guess edges.

---

## The mental model — and why it is careful

**The expensive mistake is the *wrong* cable, not the missed one.** A guessed
edge looks like a measurement; someone who trusts it troubleshoots the wrong
link. So the heuristic is strict and layered:

1. **Byte conservation** is the strong evidence. On a point-to-point cable every
   frame A sends is one B receives — so `mean(A.out) ≈ mean(B.in)` **and**
   `mean(A.in) ≈ mean(B.out)`, in **absolute** volume, not just shape. That one
   test defeats the biggest trap: two unrelated ports that both follow the
   office day-cycle correlate strongly, but their *volumes* do not match.
2. **Cross-correlation** of both directions must also be high (≥ 0.9).
3. **A volume floor** — two near-idle ports "match" trivially; nothing is
   claimed about them.
4. **Flap coincidence** (both ports go down/up together) only *supports* — a
   power cut flaps dozens of ports at once; common cause, not a cable.

And the decisive safeguard — **persistence**. A single measurement is
borderline: the same real pair flips above and below the threshold as the time
window shifts. So the map **never draws from one snapshot**. The sender records
each run's candidates, and an edge is offered only once it has been seen in a
strong majority of the recent runs (default: **8 of the last 12**).

Everything is tunable; the defaults were measured on a live network, not chosen
at a desk.

---

## What you set up

| Piece | Role |
| --- | --- |
| Item `nt.topo.linkguess` (trapper, text) | stores each run's **name-free** candidate list (gzip+base64, `ntlg1:` marker) |
| Sender step (link-state) | runs the measurement ~hourly, rides the **existing** `topo-change-sender` cron — **no new cron** |
| Map layer (read side) | `network.topology.linkguessedges` reads the recent runs, confirms the persistent pairs, and draws them as dotted guess edges |

### Privacy

The stored value carries **no names** — only `hostid:ifindex` pairs and a score.
MAC/IP/host names are customer data and stay out of history. Names are resolved
only when you open the map, for *your* account, through the Zabbix API (your
read permissions apply), and a guess edge is shown only when **both** endpoints
are hosts you may see.

---

## 1. Import the item

`nt.topo.linkguess` lives in the same template as the topology-history snapshot:
**`templates/nt_topology_change_template.yaml`** (*NT: Link-state guess
candidates (history)*). Import it and link it to the same host that already
carries the sender's trapper items (e.g. the `Zabbix server` host). History
retention on the item = how many runs the persistence gate can look back over;
14 days at an hourly cadence is plenty.

Leave the item off and the feature stays dormant — the sender skips the push and
the map shows nothing.

## 2. Turn on the sender step

The link-state measurement is **expensive** (it reads interface history across
many items), so it does **not** run every sender tick. Enable it and it runs at
most once an hour, on the cron you already have:

```sh
# in /etc/nt-topo-sender.env (or wherever the sender's environment lives)
LINKGUESS_ENABLE=1
# optional overrides (defaults shown):
# LINKGUESS_GROUPIDS=$GROUPIDS   # which groups to measure (default: same as GROUPIDS)
# LINKGUESS_WINDOW=86400         # measurement window in seconds (24 h)
# LINKGUESS_BUCKET=300           # sampling bucket in seconds (5 min)
# LINKGUESS_EVERY=3600           # minimum seconds between runs (1 h)
```

A read-only monitoring user is enough — this reads interface history, nothing
privileged. The sender's summary line gains a `linkguess:` field (`ok`, `skip`
within the interval, `empty` when nothing correlated, `push-fail` when the item
is missing).

## 3. Watch it build up

Persistence needs several runs. At the hourly default, a stable cable shows up
after roughly 8 good hours. You can watch the candidates accumulate in *Latest
data* on `nt.topo.linkguess`, or just open the map once it has had time.

---

## Tuning

| Setting | Where | Default | Raise to… |
| --- | --- | --- | --- |
| `min_r` | measurement action / core | 0.9 | demand tighter correlation |
| `vol_tol` | core | 0.45 | tolerate more volume asymmetry (riskier) |
| `LINKGUESS_WINDOW` | sender env | 24 h | smooth over a longer cycle |
| `LINKGUESS_EVERY` | sender env | 1 h | run less often (cheaper) |
| confirm window / min-seen | core constants | 12 / 8 | require longer stability before drawing |

`vol_tol` was **measured**: 0.15 rejected even a real leaf cable, because the
weaker (often asymmetric) return direction governs byte conservation; 0.45 let
the real cable through while 11 site groups still produced zero cross-site false
pairs. Loosening it further trades safety for recall — measure before you do.
