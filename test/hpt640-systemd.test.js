import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve('.');
const HPT640_DIR = path.join(REPO_ROOT, 'deploy/hpt640');
const SYSTEMD_DIR = path.join(HPT640_DIR, 'systemd');
const RUN_SERIALIZED = path.join(HPT640_DIR, 'run-serialized.sh');
const RESTART_FIRECRAWL = path.join(HPT640_DIR, 'restart-firecrawl-if-busy.sh');
const RUN_NIGHTLY = path.join(HPT640_DIR, 'run-nightly.sh');
const INSTALL_SCRIPT = path.join(HPT640_DIR, 'install-systemd.sh');

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myplaydex-hpt640-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readUnit(name) {
  return fs.readFileSync(path.join(SYSTEMD_DIR, name), 'utf8');
}

function parseSystemdDurationSeconds(raw) {
  const value = raw.trim();
  if (/^\d+min$/.test(value)) return Number.parseInt(value, 10) * 60;
  if (/^\d+h$/.test(value)) return Number.parseInt(value, 10) * 3600;
  if (/^\d+s?$/.test(value)) return Number.parseInt(value, 10);
  throw new Error(`Unsupported duration format: ${raw}`);
}

function runRestartFirecrawlFixture(dir, pgrepScript) {
  const logFile = path.join(dir, 'systemctl.log');
  const fakeSystemctl = path.join(dir, 'systemctl');
  const fakePgrep = path.join(dir, 'pgrep');
  const fakeCurl = path.join(dir, 'curl');

  fs.writeFileSync(
    fakeSystemctl,
    `#!/usr/bin/env bash
echo "$*" >> "${logFile}"
case "$*" in
  *"show -p MainPID"*) echo "12345" ;;
  *"is-active"*) echo "active" ;;
  *"restart"*) exit 0 ;;
esac
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(fakePgrep, pgrepScript, { mode: 0o755 });
  fs.writeFileSync(fakeCurl, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  const result = spawnSync(RESTART_FIRECRAWL, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SYSTEMCTL_BIN: fakeSystemctl,
      PGREP_BIN: fakePgrep,
      CURL_BIN: fakeCurl,
      SLEEP_BIN: 'true'
    }
  });

  return { result, calls: fs.readFileSync(logFile, 'utf8') };
}

describe('deploy/hpt640/run-serialized.sh', () => {
  it('serializes concurrent commands on the same lock file so they never overlap', async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, 'sync.lock');
      const logFile = path.join(dir, 'events.log');

      const p1 = spawn(
        RUN_SERIALIZED,
        [
          '--lock-file', lockFile,
          '--wait-timeout', '10',
          '--run-timeout', '10',
          '--',
          'bash', '-c',
          `echo "start-1" >> "${logFile}"; sleep 0.35; echo "end-1" >> "${logFile}"`
        ],
        { stdio: 'pipe' }
      );

      await new Promise((r) => setTimeout(r, 80));

      const p2 = spawn(
        RUN_SERIALIZED,
        [
          '--lock-file', lockFile,
          '--wait-timeout', '10',
          '--run-timeout', '10',
          '--',
          'bash', '-c',
          `echo "start-2" >> "${logFile}"; sleep 0.1; echo "end-2" >> "${logFile}"`
        ],
        { stdio: 'pipe' }
      );

      const [code1, code2] = await Promise.all([
        new Promise((resolve) => p1.on('close', resolve)),
        new Promise((resolve) => p2.on('close', resolve))
      ]);

      assert.equal(code1, 0);
      assert.equal(code2, 0);

      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      assert.deepEqual(lines, ['start-1', 'end-1', 'start-2', 'end-2']);
    });
  });

  it('enforces --run-timeout independently of lock wait time and preserves command exit code', async () => {
    await withTempDir((dir) => {
      const lockFile = path.join(dir, 'sync.lock');

      const failed = spawnSync(
        RUN_SERIALIZED,
        ['--lock-file', lockFile, '--run-timeout', '5', '--', 'bash', '-c', 'exit 42'],
        { encoding: 'utf8' }
      );
      assert.equal(failed.status, 42);

      const timedOut = spawnSync(
        RUN_SERIALIZED,
        ['--lock-file', lockFile, '--run-timeout', '1', '--', 'sleep', '5'],
        { encoding: 'utf8' }
      );
      assert.equal(timedOut.status, 124);
    });
  });

  it('runs --post-run synchronously inside the lock even on failure and bounds it with --post-run-timeout', async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, 'sync.lock');
      const logFile = path.join(dir, 'events.log');
      const postHook = path.join(dir, 'post-hook.sh');
      fs.writeFileSync(
        postHook,
        `#!/usr/bin/env bash\necho "post-start" >> "${logFile}"\nsleep 0.25\necho "post-end" >> "${logFile}"\n`,
        { mode: 0o755 }
      );

      const p1 = spawn(
        RUN_SERIALIZED,
        [
          '--lock-file', lockFile,
          '--wait-timeout', '10',
          '--run-timeout', '10',
          '--post-run', postHook,
          '--post-run-timeout', '10',
          '--',
          'bash', '-c',
          `echo "job1" >> "${logFile}"; sleep 0.1; exit 7`
        ],
        { stdio: 'pipe' }
      );

      await new Promise((r) => setTimeout(r, 80));

      const p2 = spawn(
        RUN_SERIALIZED,
        [
          '--lock-file', lockFile,
          '--wait-timeout', '10',
          '--run-timeout', '10',
          '--',
          'bash', '-c',
          `echo "job2" >> "${logFile}"`
        ],
        { stdio: 'pipe' }
      );

      const [code1, code2] = await Promise.all([
        new Promise((resolve) => p1.on('close', resolve)),
        new Promise((resolve) => p2.on('close', resolve))
      ]);

      assert.equal(code1, 7, 'sync command exit code must be preserved');
      assert.equal(code2, 0);

      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      assert.deepEqual(lines, ['job1', 'post-start', 'post-end', 'job2']);

      // Verify --post-run-timeout bounds a stuck post-run hook without masking command exit code.
      const stuckHook = path.join(dir, 'stuck-hook.sh');
      fs.writeFileSync(stuckHook, '#!/usr/bin/env bash\nsleep 5\n', { mode: 0o755 });
      const bounded = spawnSync(
        RUN_SERIALIZED,
        [
          '--lock-file', lockFile,
          '--post-run', stuckHook,
          '--post-run-timeout', '1',
          '--',
          'true'
        ],
        { encoding: 'utf8' }
      );
      assert.equal(bounded.status, 0);
      assert.match(bounded.stderr, /post-run hook failed/);
    });
  });
});

describe('deploy/hpt640/restart-firecrawl-if-busy.sh', () => {
  it('skips restart when firecrawl-local is active, has no browser children, and health check passes', async () => {
    await withTempDir((dir) => {
      const { result, calls } = runRestartFirecrawlFixture(dir, '#!/usr/bin/env bash\nexit 1\n');
      assert.equal(result.status, 0);
      assert.match(result.stdout, /skipping restart/);
      assert.doesNotMatch(calls, /restart/);
    });
  });

  it('restarts firecrawl-local and verifies health when browser child processes are present', async () => {
    await withTempDir((dir) => {
      const { result, calls } = runRestartFirecrawlFixture(
        dir,
        '#!/usr/bin/env bash\necho "99999"\nexit 0\n'
      );
      assert.equal(result.status, 0);
      assert.match(calls, /--user restart firecrawl-local\.service/);
    });
  });
});

describe('deploy/hpt640/run-nightly.sh', () => {
  it('runs the five daily batch units sequentially in deterministic order with dedupe last', async () => {
    await withTempDir((dir) => {
      const logFile = path.join(dir, 'units.log');
      const fakeSystemctl = path.join(dir, 'systemctl');
      fs.writeFileSync(
        fakeSystemctl,
        `#!/usr/bin/env bash\necho "$*" >> "${logFile}"\nexit 0\n`,
        { mode: 0o755 }
      );

      const result = spawnSync(RUN_NIGHTLY, [], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SYSTEMCTL_BIN: fakeSystemctl,
          SLEEP_BIN: 'true'
        }
      });

      assert.equal(result.status, 0);
      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      assert.deepEqual(calls, [
        '--user start myplaydex-local-councils.service',
        '--user start myplaydex-dlgsc.service',
        '--user start myplaydex-venues.service',
        '--user start myplaydex-crawler-harness.service',
        '--user start myplaydex-dedupe.service'
      ]);
    });
  });

  it('retries a failed step once inline and continues remaining steps on persistent failure', async () => {
    await withTempDir((dir) => {
      const logFile = path.join(dir, 'units.log');
      const stateFile = path.join(dir, 'venues-failed-once');
      const fakeSystemctl = path.join(dir, 'systemctl');
      fs.writeFileSync(
        fakeSystemctl,
        `#!/usr/bin/env bash
echo "$*" >> "${logFile}"
unit="\${3:-}"
if [[ "$unit" == "myplaydex-dlgsc.service" ]]; then
  exit 1
fi
if [[ "$unit" == "myplaydex-venues.service" ]]; then
  if [[ ! -f "${stateFile}" ]]; then
    touch "${stateFile}"
    exit 1
  fi
  exit 0
fi
exit 0
`,
        { mode: 0o755 }
      );

      const result = spawnSync(RUN_NIGHTLY, ['--retry-delay', '0'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SYSTEMCTL_BIN: fakeSystemctl,
          SLEEP_BIN: 'true'
        }
      });

      assert.equal(result.status, 1, 'persistent failure in a step must exit non-zero');
      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      assert.deepEqual(calls, [
        '--user start myplaydex-local-councils.service',
        '--user start myplaydex-dlgsc.service',
        '--user start myplaydex-dlgsc.service',
        '--user start myplaydex-venues.service',
        '--user start myplaydex-venues.service',
        '--user start myplaydex-crawler-harness.service',
        '--user start myplaydex-dedupe.service'
      ]);
    });
  });
});

describe('deploy/hpt640/systemd units and install-systemd.sh', () => {
  it('replaces the five individual daily timers with myplaydex-nightly.timer and myplaydex-nightly.service', () => {
    const removedTimers = [
      'myplaydex-local-councils.timer',
      'myplaydex-dlgsc.timer',
      'myplaydex-venues.timer',
      'myplaydex-crawler-harness.timer',
      'myplaydex-dedupe.timer'
    ];
    for (const timer of removedTimers) {
      assert.equal(
        fs.existsSync(path.join(SYSTEMD_DIR, timer)),
        false,
        `${timer} must be removed in favor of myplaydex-nightly.timer`
      );
    }

    const nightlyTimer = readUnit('myplaydex-nightly.timer');
    assert.match(nightlyTimer, /^OnCalendar=\*-\*-\* 01:30:00 Australia\/Perth$/m);
    assert.match(nightlyTimer, /^Persistent=true$/m);

    const nightlyService = readUnit('myplaydex-nightly.service');
    assert.match(nightlyService, /^Type=oneshot$/m);
    assert.match(nightlyService, /deploy\/hpt640\/run-nightly\.sh/);
    const timeoutMatch = nightlyService.match(/^TimeoutStartSec=(.+)$/m);
    assert.ok(timeoutMatch, 'myplaydex-nightly.service must set TimeoutStartSec');
    assert.ok(
      parseSystemdDurationSeconds(timeoutMatch[1]) >= 240 * 60,
      'myplaydex-nightly.service TimeoutStartSec must cover retries and interleaved drips'
    );
  });

  it('sets Persistent=false on all recurring drip timers to prevent post-reboot bursts', () => {
    const dripTimers = [
      'myplaydex-facebook.timer',
      'myplaydex-eventbrite.timer',
      'myplaydex-humanitix.timer',
      'myplaydex-organizer-websites.timer'
    ];
    for (const timer of dripTimers) {
      const content = readUnit(timer);
      assert.match(content, /^Persistent=false$/m, `${timer} must set Persistent=false`);
    }
  });

  it('wraps every sync service in run-serialized.sh with TimeoutStartSec covering wait + run + post-run budgets', () => {
    const syncServices = [
      'myplaydex-facebook.service',
      'myplaydex-eventbrite.service',
      'myplaydex-humanitix.service',
      'myplaydex-organizer-websites.service',
      'myplaydex-local-councils.service',
      'myplaydex-dlgsc.service',
      'myplaydex-venues.service',
      'myplaydex-crawler-harness.service',
      'myplaydex-dedupe.service'
    ];

    for (const unit of syncServices) {
      const content = readUnit(unit);
      assert.match(content, /ExecStart=.*deploy\/hpt640\/run-serialized\.sh/, `${unit} must use run-serialized.sh`);
      const waitMatch = content.match(/--wait-timeout\s+(\d+)/);
      const runMatch = content.match(/--run-timeout\s+(\d+)/);
      const postMatch = content.match(/--post-run-timeout\s+(\d+)/);
      const timeoutMatch = content.match(/^TimeoutStartSec=(.+)$/m);

      assert.ok(waitMatch, `${unit} must pass --wait-timeout`);
      assert.ok(runMatch, `${unit} must pass --run-timeout`);
      assert.ok(timeoutMatch, `${unit} must set TimeoutStartSec`);

      const waitSec = Number.parseInt(waitMatch[1], 10);
      const runSec = Number.parseInt(runMatch[1], 10);
      const postSec = postMatch ? Number.parseInt(postMatch[1], 10) : 0;
      const unitTimeoutSec = parseSystemdDurationSeconds(timeoutMatch[1]);

      assert.ok(
        unitTimeoutSec > waitSec + runSec + postSec,
        `${unit} TimeoutStartSec (${unitTimeoutSec}s) must exceed wait (${waitSec}s) + run (${runSec}s) + post-run (${postSec}s)`
      );
    }
  });

  it('handles Firecrawl restart synchronously via --post-run inside the lock and removes async ExecStopPost and polling loops', () => {
    for (const unit of ['myplaydex-organizer-websites.service', 'myplaydex-venues.service']) {
      const content = readUnit(unit);
      assert.match(
        content,
        /--post-run\s+%h\/Source\/MyPlaydex\/deploy\/hpt640\/restart-firecrawl-if-busy\.sh/,
        `${unit} must pass --post-run restart-firecrawl-if-busy.sh`
      );
      assert.match(content, /--post-run-timeout\s+\d+/, `${unit} must pass --post-run-timeout`);
      assert.doesNotMatch(content, /ExecStopPost=/, `${unit} must not trigger async ExecStopPost restart`);
    }

    const restartService = readUnit('firecrawl-local-restart.service');
    assert.match(restartService, /deploy\/hpt640\/run-serialized\.sh/);
    assert.match(restartService, /deploy\/hpt640\/restart-firecrawl-if-busy\.sh/);
    assert.doesNotMatch(restartService, /while \[/);
  });

  it('removes out-of-band Restart=on-failure from nightly-orchestrated services', () => {
    const nightlyUnits = [
      'myplaydex-local-councils.service',
      'myplaydex-dlgsc.service',
      'myplaydex-venues.service',
      'myplaydex-crawler-harness.service',
      'myplaydex-dedupe.service'
    ];
    for (const unit of nightlyUnits) {
      const content = readUnit(unit);
      assert.doesNotMatch(
        content,
        /^Restart=on-failure$/m,
        `${unit} should let run-nightly.sh handle inline retries in order`
      );
    }
  });

  it('install-systemd.sh disables and removes stale managed symlinks and orphaned .wants links', async () => {
    await withTempDir((dir) => {
      const fakeHome = path.join(dir, 'home');
      const userDir = path.join(fakeHome, '.config/systemd/user');
      const wantsDir = path.join(userDir, 'timers.target.wants');
      fs.mkdirSync(wantsDir, { recursive: true });

      const staleLink = path.join(userDir, 'myplaydex-venues.timer');
      fs.symlinkSync(path.join(SYSTEMD_DIR, 'myplaydex-venues.timer'), staleLink);
      const orphanWantsLink = path.join(wantsDir, 'myplaydex-venues.timer');
      fs.symlinkSync(staleLink, orphanWantsLink);

      const unrelatedTarget = path.join(dir, 'custom.service');
      fs.writeFileSync(unrelatedTarget, '[Unit]\nDescription=Custom\n');
      const unrelatedLink = path.join(userDir, 'custom.service');
      fs.symlinkSync(unrelatedTarget, unrelatedLink);

      const logFile = path.join(dir, 'systemctl.log');
      const fakeBinDir = path.join(dir, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeBinDir, 'systemctl'),
        `#!/usr/bin/env bash\necho "$*" >> "${logFile}"\nexit 0\n`,
        { mode: 0o755 }
      );

      const result = spawnSync(INSTALL_SCRIPT, [], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${fakeBinDir}:${process.env.PATH}`
        }
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(staleLink), false, 'stale managed symlink must be removed');
      assert.equal(fs.existsSync(orphanWantsLink), false, 'orphaned .wants symlink must be removed');
      assert.equal(fs.lstatSync(unrelatedLink).isSymbolicLink(), true, 'unrelated symlink must be preserved');
      assert.equal(
        fs.lstatSync(path.join(userDir, 'myplaydex-nightly.timer')).isSymbolicLink(),
        true,
        'myplaydex-nightly.timer must be linked'
      );

      const calls = fs.readFileSync(logFile, 'utf8');
      assert.match(calls, /--user disable --now myplaydex-venues\.timer/);
      assert.match(calls, /--user daemon-reload/);
    });
  });
});
