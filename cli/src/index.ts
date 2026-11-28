import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, type Config } from './config';
import { tryLock } from './ledger-lock';
import { ledgerPath } from './usage/ledger';
import { ALL_SOURCES, type Source } from './usage/types';

const HELP = `ccusage-cloud - sync local Claude Code, Codex, Pi and OpenCode usage to a ccusage-cloud server

Usage:
  ccusage-cloud <command> [options]

Commands:
  login    Save credentials for a ccusage-cloud server
  enroll   Redeem a one-time enroll code from the dashboard
  sync     Upload new or changed usage to the server
  status   Show the server, last sync time, and usage not yet uploaded

Options:
  --server <url>      Server URL (login, enroll)
  --token <token>     Device token (login)
  --code <code>       One-time enroll code (enroll)
  --rescan            Re-read every log and re-upload all usage (sync)
  --source <source>   Only read and upload one source: claude, codex, pi or opencode (sync, status)
  --redact-projects   Replace project paths with opaque hashes
  -h, --help          Show this help

Examples:
  ccusage-cloud login --server https://example.com --token <token>
  ccusage-cloud sync
  ccusage-cloud status`;

const BUSY = 'Skipped: another sync is running.';

/**
 * `--source` (R44): an older CLI took it to limit collection and upload to one source, and a
 * scheduled command may still pass it. Omitted means every source; anything but claude, codex, pi or opencode is an
 * error, so a device never uploads more than its command asked for.
 */
function parseSources(value: string | undefined): readonly Source[] | Error {
  if (value === undefined) return ALL_SOURCES;
  if ((ALL_SOURCES as readonly string[]).includes(value)) return [value as Source];
  return new Error(
    `Unsupported --source "${value}": this version reads only claude, codex, pi or opencode usage. ` +
      'Use --source claude, --source codex, --source pi, --source opencode, or omit --source for all.',
  );
}

function loggedIn(redactFlag: boolean | undefined): Config | null {
  const cfg = loadConfig();
  if (!cfg) return null;
  return { ...cfg, redactProjects: redactFlag ?? cfg.redactProjects ?? false };
}

export async function run(argv: string[]): Promise<number> {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        token: { type: 'string' },
        server: { type: 'string' },
        code: { type: 'string' },
        rescan: { type: 'boolean' },
        'redact-projects': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        source: { type: 'string' },
        // Retired with ccusage; still accepted (and ignored) so old enroll scripts and cron lines keep working.
        'ccusage-bin': { type: 'string' },
        full: { type: 'boolean' },
      },
    }));
  } catch (err) {
    console.error((err as Error).message);
    console.error(HELP);
    return 1;
  }
  const cmd = positionals[0];

  if (values.help || cmd === 'help') {
    console.log(HELP);
    return 0;
  }

  if (!cmd) {
    console.log(HELP);
    return 0;
  }

  if (cmd === 'login') {
    if (!values.server || !values.token) {
      console.error('login requires --server <url> and --token <token>');
      return 1;
    }
    saveConfig({
      serverUrl: values.server,
      token: values.token,
      redactProjects: values['redact-projects'] ?? false,
    });
    console.log('Saved credentials.');
    return 0;
  }

  if (cmd === 'enroll') {
    if (!values.server || !values.code) {
      console.error('enroll requires --server <url> and --code <code>');
      return 1;
    }
    const { enrollDevice } = await import('./enroll');
    try {
      await enrollDevice({
        serverUrl: values.server,
        code: values.code,
        redactProjects: values['redact-projects'] ?? false,
      });
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
    console.log('Enrolled this device.');
    return 0;
  }

  const sources = parseSources(values.source);

  if (cmd === 'sync') {
    if (sources instanceof Error) {
      console.error(sources.message);
      return 1;
    }
    const cfg = loggedIn(values['redact-projects']);
    if (!cfg) {
      console.error('Not logged in. Run `ccusage-cloud login --server <url> --token <token>`.');
      return 1;
    }
    const release = tryLock(ledgerPath());
    if (!release) {
      console.log(BUSY);
      return 0;
    }
    const { syncUsage } = await import('./sync');
    try {
      const { uploaded, chunks, filesRead, rejected } = await syncUsage(cfg, {
        rescan: values.rescan ?? false,
        sources,
      });
      console.log(`Read ${filesRead} log file(s); uploaded ${uploaded} bucket(s) in ${chunks} request(s).`);
      if (rejected > 0) console.log(`${rejected} file(s) were superseded by a newer sync; they'll be re-sent next time.`);
    } catch (err) {
      console.error(`Sync failed: ${(err as Error).message}`);
      return 1;
    } finally {
      release();
    }
    return 0;
  }

  if (cmd === 'status') {
    if (sources instanceof Error) {
      console.error(sources.message);
      return 1;
    }
    const cfg = loggedIn(values['redact-projects']);
    if (!cfg) {
      console.error('Not logged in.');
      return 1;
    }
    const release = tryLock(ledgerPath());
    if (!release) {
      console.log(BUSY);
      return 0;
    }
    const { usageStatus } = await import('./sync');
    let s;
    try {
      s = usageStatus(cfg, { sources });
    } catch (err) {
      console.error(`Status failed: ${(err as Error).message}`);
      return 1;
    } finally {
      release();
    }
    console.log(`Server:    ${cfg.serverUrl}`);
    console.log(`Last sync: ${s.lastSyncAt === null ? 'never' : new Date(s.lastSyncAt).toISOString()}`);
    console.log(`Files:     ${s.files}`);
    console.log(`Buckets:   ${s.buckets}`);
    console.log(`Pending:   ${s.dirtyFiles} file(s)`);
    return 0;
  }

  console.error(`Unknown command: ${cmd}`);
  console.error(HELP);
  return 1;
}

// Only run when executed directly (not when imported by tests)
const isMain = fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  // Set exitCode and let the event loop drain instead of calling process.exit().
  // A synchronous process.exit() right after fetch() aborts on Windows with
  // "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\\win\\async.c"
  // because libuv is still tearing down undici's keep-alive handle. Idle undici
  // sockets are unref'd on Node >= 20, so the process still exits promptly.
  const argv = process.argv.slice(2);
  run(argv)
    .then(async (code) => {
      // Best-effort self-update after a clean sync, only in the real CLI process.
      // Wrapped so nothing here — not even the dynamic import — can change the
      // exit code or escape to the outer catch.
      if (code === 0 && argv[0] === 'sync') {
        try {
          const { maybeSelfUpdate } = await import('./selfupdate');
          await maybeSelfUpdate({ cliPath: process.argv[1]! });
        } catch {
          // ignore: self-update must never affect sync's outcome
        }
      }
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
