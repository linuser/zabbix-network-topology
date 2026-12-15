<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit test for Topology\AlertSummary.
 *
 * Pure PHP — no DB/session/HTTP/Zabbix. Covers the behaviour the detail-panel
 * "who was alerted?" row depends on:
 *  - grouping alert rows per host; notify_failed set iff any row failed
 *  - status mapping (0/1/2/3 -> enum strings)
 *  - glyph mapping by mediatype.type (mail/script/sms/webhook, else bell)
 *  - deleted mediatype -> medium null + bell glyph; deleted user -> user null
 *  - error scrubbing: mail addresses and phone/number runs masked, and the
 *    error only surfaces for failed rows (never for sent)
 *  - rows sorted chronologically; alerts for unknown events dropped
 *
 * Usage:  php tests/AlertSummaryTest.php
 */

spl_autoload_register(static function (string $class): void {
    $prefix = 'Modules\\NetworkTopology\\';
    if (strncmp($class, $prefix, strlen($prefix)) !== 0) {
        return;
    }
    $parts = explode('\\', substr($class, strlen($prefix)));
    $file  = array_pop($parts);
    $dir   = implode('/', array_map('strtolower', $parts));
    $path  = dirname(__DIR__) . '/' . $dir . '/' . $file . '.php';
    if (is_file($path)) {
        require $path;
    }
});

use Modules\NetworkTopology\Topology\AlertSummary as Sum;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-50s got=%-30s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// host 10 (e1) escalated twice: webhook sent + email failed -> a delivery failed
//   but someone WAS reached, so notify_failed must be FALSE.
// host 20 (e2): sms sent -> FALSE.
// host 30 (e3): only a failed delivery -> notify_failed TRUE (nobody reached).
// host 40 (e4): a High problem with NO alert at all -> no_contact TRUE, no rows.
// host 50 (e5): High but SUPPRESSED (maintenance) and no alert -> excluded (absent).
// host 60 (e6): no alert but only Average severity -> excluded (absent).
// Event e9: not in open_events -> dropped.
$alerts = [
    ['eventid' => 'e1', 'userid' => 'u1', 'mediatypeid' => 'm_wh', 'status' => 1, 'clock' => 200, 'error' => ''],
    ['eventid' => 'e1', 'userid' => 'u1', 'mediatypeid' => 'm_mail', 'status' => 2, 'clock' => 100,
        'error' => 'SIGNL4 to pat@kunde.de / +49 170 1234567 failed: TLS handshake failed'],
    ['eventid' => 'e2', 'userid' => 'u2', 'mediatypeid' => 'm_sms', 'status' => 1, 'clock' => 50, 'error' => ''],
    ['eventid' => 'e3', 'userid' => 'u2', 'mediatypeid' => 'm_mail', 'status' => 2, 'clock' => 70, 'error' => 'relay refused'],
    ['eventid' => 'e9', 'userid' => 'u1', 'mediatypeid' => 'm_wh', 'status' => 2, 'clock' => 10, 'error' => 'x'],
];
// $now fixed; clock values relative to it. GRACE = 300s.
$NOW = 1000000;
$open_events = [
    'e1' => ['hostid' => '10', 'severity' => 4, 'suppressed' => false, 'clock' => 900000],
    'e2' => ['hostid' => '20', 'severity' => 4, 'suppressed' => false, 'clock' => 900000],
    'e3' => ['hostid' => '30', 'severity' => 5, 'suppressed' => false, 'clock' => 900000],
    'e4' => ['hostid' => '40', 'severity' => 5, 'suppressed' => false, 'clock' => 900000],  // High, old, no alert -> no_contact
    'e5' => ['hostid' => '50', 'severity' => 5, 'suppressed' => true,  'clock' => 900000],  // suppressed -> excluded
    'e6' => ['hostid' => '60', 'severity' => 3, 'suppressed' => false, 'clock' => 900000],  // below High -> excluded
    'e7' => ['hostid' => '70', 'severity' => 5, 'suppressed' => false, 'clock' => 999800],  // High but 200s old (< grace) -> excluded
];
$user_names = ['u1' => 'Pat Doe', 'u2' => 'Sam Roe'];  // u-less alert later
$media = [
    'm_wh'   => ['type' => 4, 'name' => 'Signl4'],
    'm_mail' => ['type' => 0, 'name' => 'Email ops'],
    'm_sms'  => ['type' => 2, 'name' => 'SMS gateway'],
];

$r = Sum::build($alerts, $open_events, $user_names, $media, $NOW);

echo "Grouping + notify_failed (failed AND no success)\n";
// PHP coerces numeric string keys to ints; json_encode still emits {"10":…}.
// 10/20/30 have alerts; 40 appears only for no_contact; 50/60/70 excluded.
check('four hosts',           array_keys($r),            [10, 20, 30, 40]);
// Reached someone despite a failed attempt -> pill stays off.
check('host10 notify_failed', $r['10']['notify_failed'], false);
check('host20 notify_failed', $r['20']['notify_failed'], false);
// Only a failed delivery, nobody reached -> pill on.
check('host30 notify_failed', $r['30']['notify_failed'], true);
check('host10 two rows',      count($r['10']['rows']),   2);
check('e9 dropped',           isset($r['e9']),           false);

echo "no_contact (High+, unsuppressed, zero alerts)\n";
check('host40 no_contact',    $r['40']['no_contact'],    true);
check('host40 no rows',       count($r['40']['rows']),   0);
check('host40 notify_failed', $r['40']['notify_failed'], false);
check('host10 no_contact',    $r['10']['no_contact'],    false);  // has alerts
check('host30 no_contact',    $r['30']['no_contact'],    false);  // has a (failed) alert
check('host50 excluded (suppressed)', isset($r['50']),   false);
check('host60 excluded (low sev)',    isset($r['60']),   false);
check('host70 excluded (within grace)', isset($r['70']), false);

echo "Chronological order (host 10: failed@100 before sent@200)\n";
check('row0 status', $r['10']['rows'][0]['status'], Sum::ST_FAILED);
check('row1 status', $r['10']['rows'][1]['status'], Sum::ST_SENT);

echo "Glyph + medium + user mapping\n";
check('webhook glyph', $r['10']['rows'][1]['glyph'],  'webhook');
check('mail glyph',    $r['10']['rows'][0]['glyph'],  'mail');
check('sms glyph',     $r['20']['rows'][0]['glyph'],  'sms');
check('medium name',   $r['10']['rows'][1]['medium'], 'Signl4');
check('user name',     $r['10']['rows'][0]['user'],   'Pat Doe');

echo "Error scrubbing (only on failed rows)\n";
check('mail masked',   strpos($r['10']['rows'][0]['error'], 'pat@kunde.de'),  false);
check('phone masked',  strpos($r['10']['rows'][0]['error'], '1234567'),       false);
check('diag kept',     strpos($r['10']['rows'][0]['error'], 'TLS handshake') !== false, true);
check('sent has no error', $r['10']['rows'][1]['error'], null);

echo "Deleted mediatype -> medium null + bell; deleted user -> user null\n";
$r2 = Sum::build(
    [['eventid' => 'e1', 'userid' => 'gone', 'mediatypeid' => 'deleted', 'status' => 0, 'clock' => 1, 'error' => '']],
    ['e1' => ['hostid' => '30', 'severity' => 3, 'suppressed' => false]],
    [],   // no user names
    []    // no media types
);
check('fallback glyph',  $r2['30']['rows'][0]['glyph'],  'bell');
check('fallback medium', $r2['30']['rows'][0]['medium'], null);
check('fallback user',   $r2['30']['rows'][0]['user'],   null);
// Only not_sent (queued, nothing failed) -> not a failure, pill off.
check('pending not_failed', $r2['30']['notify_failed'], false);
check('status not_sent', $r2['30']['rows'][0]['status'], Sum::ST_NOT_SENT);
// Has an alert row (queued) + below High -> no_contact stays off.
check('pending no_contact', $r2['30']['no_contact'], false);

echo "scrubError() directly\n";
check('scrub email', Sum::scrubError('mail foo.bar+x@a.co down'), 'mail [address] down');

echo "\n";
if ($failures === 0) {
    echo "AlertSummaryTest: ALL PASS\n";
    exit(0);
}
printf("AlertSummaryTest: %d FAILURE(S)\n", $failures);
exit(1);
