// Runs candidate tests as an unprivileged user in a transient systemd unit. The probe runs from a root-owned copy of
// this file inside the same unit configuration, so this module imports only Node built-ins.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Sandbox { user: string; root: string; sudo: string }
export interface SandboxPlan { unit: string; cwd: string; readOnly: string[]; writable: string[]; environment: Record<string, string> }

const tools = { systemdRun: '/usr/bin/systemd-run', systemctl: '/usr/bin/systemctl', useradd: '/usr/sbin/useradd', install: '/usr/bin/install',
  chmod: '/usr/bin/chmod' };
const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
// systemd splits path lists on spaces and reads ':', '-', and '+' as options, so a path keeps to a plain character set.
// Each segment starts with a letter, a digit, or '_', so no segment is '.' or '..'. A '/' must separate the
// segments, so the pattern has one way to match and cannot backtrack exponentially.
const plainPath = /^\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\/?)?$/;

export function checkedPath(path: string): string {
  if (!plainPath.test(path)) {
    throw new Error(`The test sandbox cannot use the path ${JSON.stringify(path.slice(0, 200))}`);
  }
  return path;
}

export function sandboxFromEnvironment(environment: NodeJS.ProcessEnv = process.env): Sandbox | undefined {
  const user = environment.SDLC_TEST_USER;
  if (!user) return undefined;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error('SDLC_TEST_USER must be a plain system user name');
  return { user, root: checkedPath(environment.SDLC_TEST_ROOT || '/srv/sdlc-test'),
    sudo: checkedPath(environment.SDLC_TEST_SUDO || '/usr/bin/sudo') };
}

interface Elevation { accepted?: number[]; user?: string; step?: string }

const elevated = (sandbox: Sandbox, args: string[], user?: string) => spawnSync(sandbox.sudo,
  ['-n', ...user ? ['-u', user] : [], ...args], { cwd: '/', encoding: 'utf8', env: { PATH: systemPath }, timeout: 120_000 });

function elevate(sandbox: Sandbox, args: string[], { accepted = [0], user, step = 'setup' }: Elevation = {}): void {
  const result = elevated(sandbox, args, user);
  if (result.error || !accepted.includes(result.status ?? -1)) {
    throw new Error(`Test sandbox ${step} failed: ${args[0]} exited with ${result.error?.message ?? result.signal ?? result.status}: ` +
      `${(result.stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)}`);
  }
}

const prepared = new Set<string>();
export const probeFile = (sandbox: Sandbox) => join(sandbox.root, 'sandbox-probe.ts');

// The user has no password, home, or login shell, and is in no group but its own; useradd exits 9 when it exists.
export function prepareSandbox(sandbox: Sandbox): void {
  const key = JSON.stringify(sandbox);
  if (prepared.has(key)) return;
  elevate(sandbox, [tools.useradd, '--system', '--user-group', '--no-create-home', '--home-dir', '/nonexistent',
    '--shell', '/usr/sbin/nologin', sandbox.user], { accepted: [0, 9] });
  elevate(sandbox, [tools.install, '-d', '-m', '0755', '-o', 'root', '-g', 'root', sandbox.root]);
  elevate(sandbox, [tools.install, '-m', '0644', '-o', 'root', '-g', 'root', fileURLToPath(import.meta.url), probeFile(sandbox)]);
  prepared.add(key);
}

// Each directory sits directly in the root-owned root, so the test user can change its entries but cannot replace it.
export function sandboxDirectories(sandbox: Sandbox, names: string[]): Record<string, string> {
  const id = randomUUID();
  const directories = Object.fromEntries(names.map(name => [name, join(sandbox.root, `${id}-${name}`)]));
  elevate(sandbox, [tools.install, '-d', '-m', '0755', '-o', sandbox.user, '-g', sandbox.user, ...Object.values(directories)]);
  return directories;
}

// ProtectSystem=strict makes every file system read-only, and ProtectHome=tmpfs hides /home, /root, and /run/user
// except the bound checkout. The unit has no network but loopback, no device, and no way to gain privileges.
// systemd 259 leaves CAP_SETPCAP and CAP_SYS_ADMIN in the inheritable set of a unit that uses namespaces, so the
// empty CapabilityBoundingSet also clears the inheritable set, and no capability can enter the unit.
export function sandboxArguments(sandbox: Sandbox, plan: SandboxPlan, command: string[], timeoutMs: number): string[] {
  const properties = ['ProtectSystem=strict', 'ProtectHome=tmpfs', `BindReadOnlyPaths=${plan.readOnly.map(checkedPath).join(' ')}`,
    `ReadWritePaths=${plan.writable.map(checkedPath).join(' ')}`, 'PrivateTmp=yes', 'PrivateNetwork=yes', 'PrivateDevices=yes',
    'PrivateIPC=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'RestrictSUIDSGID=yes', 'ProtectProc=invisible',
    'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectKernelLogs=yes', 'ProtectControlGroups=yes',
    'ProtectClock=yes', 'ProtectHostname=yes', 'RestrictNamespaces=yes', 'RestrictRealtime=yes', 'LockPersonality=yes',
    'UMask=0022', 'KillMode=control-group',
    `RuntimeMaxSec=${timeoutMs / 1_000}s`, 'TimeoutStopSec=10s'];
  // The test file names come from the candidate, so systemd must not expand ${NAME} in them. Without --collect, a failed
  // unit stays loaded until the validator reads its result.
  return ['-n', tools.systemdRun, '--quiet', '--pipe', '--wait', '--service-type=exec', '--expand-environment=no',
    `--unit=${plan.unit}`, `--uid=${sandbox.user}`, `--gid=${sandbox.user}`, `--working-directory=${checkedPath(plan.cwd)}`,
    ...properties.flatMap(property => ['--property', property]),
    ...Object.entries(plan.environment).sort().map(([name, value]) => `--setenv=${name}=${value}`), '--', ...command];
}

export const sandboxPath = (node: string) => `${checkedPath(dirname(node))}:${systemPath}`;

export type SandboxRun = SpawnSyncReturns<string> & { abnormal: boolean };

// systemd-run --wait exits with 1 after a core dump, an OOM kill, or a timeout, as after a failing test. Only the unit
// result from systemd shows that the main process exited normally; a test cannot write it.
function exitedNormally(sandbox: Sandbox, unit: string, status: number): boolean {
  const shown = elevated(sandbox, [tools.systemctl, 'show', '--property=Result', '--property=ExecMainCode',
    '--property=ExecMainStatus', unit]);
  const values = new Map((shown.stdout ?? '').split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  // ExecMainCode 1 is CLD_EXITED; a signal or a core dump has 2 or 3.
  return !shown.error && shown.status === 0 && values.get('Result') === 'exit-code' && values.get('ExecMainCode') === '1' &&
    values.get('ExecMainStatus') === String(status);
}

// Stopping systemd-run does not stop the unit. RuntimeMaxSec also applies if the validator exits before cleanup.
export function runSandboxed(sandbox: Sandbox, plan: SandboxPlan, command: string[], timeoutMs: number): SandboxRun {
  const unit = `${plan.unit}.service`;
  try {
    const result = spawnSync(sandbox.sudo, sandboxArguments(sandbox, plan, command, timeoutMs),
      { encoding: 'utf8', env: { PATH: systemPath }, timeout: timeoutMs, maxBuffer: 64_000_000 });
    const abnormal = Boolean(result.error) || result.signal !== null ||
      (result.status !== 0 && !exitedNormally(sandbox, unit, result.status ?? -1));
    return { ...result, abnormal };
  } finally {
    for (const verb of ['stop', 'reset-failed']) {
      spawnSync(sandbox.sudo, ['-n', tools.systemctl, verb, unit], { stdio: 'ignore', env: { PATH: systemPath }, timeout: 120_000 });
    }
  }
}

// V8 creates each coverage file with mode 0600, so the runner user cannot read the files of the test user. After the
// unit stops, the test user makes its own outputs readable. chmod -R does not follow a link that it finds.
export function shareOutputs(sandbox: Sandbox, directories: string[]): void {
  elevate(sandbox, [tools.chmod, '-R', 'go+rX', '--', ...directories.map(checkedPath)],
    { user: sandbox.user, step: 'output collection' });
}

// The test user wrote these files, so a reader accepts only regular files and never follows a symbolic link.
export function readUntrusted(path: string, limit: number): Buffer | undefined {
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read the test output ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  try {
    const stats = fstatSync(descriptor);
    const size = stats.size;
    if (!stats.isFile() || size > limit) throw new Error(`The test output ${path} is not a regular file within ${limit} bytes`);
    const content = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(descriptor, content, offset, size - offset, offset);
      if (!read) break;
      offset += read;
    }
    return content.subarray(0, offset);
  } finally { closeSync(descriptor); }
}

export const coverageLimits = { files: 50_000, bytes: 256 * 1024 * 1024, total: 2 * 1024 * 1024 * 1024 };

// V8 writes only coverage-<pid>-<time>-<sequence>.json files. Any other entry means that a test changed the directory.
export function collectCoverage(source: string, destination: string, limits = coverageLimits): number {
  if (!lstatSync(source).isDirectory()) throw new Error('The raw coverage directory is not a directory');
  const entries = readdirSync(source, { withFileTypes: true });
  if (entries.length > limits.files) throw new Error(`The raw coverage directory has more than ${limits.files} entries`);
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  let total = 0;
  for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
    if (!entry.isFile() || !/^coverage-\d{1,10}-\d{1,16}-\d{1,10}\.json$/.test(entry.name)) {
      throw new Error(`The raw coverage directory has an unexpected entry: ${JSON.stringify(entry.name.slice(0, 100))}`);
    }
    const content = readUntrusted(join(source, entry.name), limits.bytes);
    if (!content) throw new Error(`The raw coverage file ${entry.name} disappeared`);
    total += content.length;
    if (total > limits.total) throw new Error(`The raw coverage data exceeds ${limits.total} bytes`);
    writeFileSync(join(destination, entry.name), content);
  }
  return entries.length;
}

export interface ProbeSpec {
  user: string; runner: number; readOnlyFiles: string[]; readOnlyDirectories: string[]; hidden: string[]; writable: string[];
}
type Outcome = 'allowed' | 'denied' | string;
export interface ProbeFacts {
  user: string; uid: number; gid: number; status?: string; interfaces: string[]; sudo: number | null;
  files: Record<string, Outcome>; directories: Record<string, Outcome>; hidden: Record<string, Outcome>; writable: Record<string, Outcome>;
}

const denials = ['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR'];
const attempt = (action: () => void): Outcome => {
  try { action(); return 'allowed'; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    return denials.includes(code) ? 'denied' : code;
  }
};
// The value stays on its own line, so an empty field never reads the next one.
const statusField = (status: string, name: string) => new RegExp(`^${name}:(.*)$`, 'm').exec(status)?.[1]?.trim();

// The probe fails closed: each fact must show the isolation that the unit claims, or the suite does not run.
export function probeFailures(spec: ProbeSpec, facts: ProbeFacts): string[] {
  const failures: string[] = [];
  if (facts.user !== spec.user || facts.uid === 0 || facts.uid === spec.runner) {
    failures.push(`runs as ${facts.user} (uid ${facts.uid}), not as the unprivileged user ${spec.user}`);
  }
  if (facts.status === undefined) failures.push('cannot read its process status');
  else {
    for (const name of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) {
      if (!/^0+$/.test(statusField(facts.status, name) ?? '')) failures.push(`has capabilities in ${name}`);
    }
    if (statusField(facts.status, 'NoNewPrivs') !== '1') failures.push('can gain privileges');
    const groups = (statusField(facts.status, 'Groups') ?? '').split(/\s+/).filter(Boolean);
    if (groups.some(group => Number(group) !== facts.gid)) failures.push(`belongs to other groups: ${groups.join(' ')}`);
  }
  if (facts.interfaces.some(name => name !== 'lo')) failures.push(`has network interfaces: ${facts.interfaces.join(' ')}`);
  if (facts.sudo === 0) failures.push('can run sudo');
  const check = (outcomes: Record<string, Outcome>, expected: Outcome, verb: string) => {
    for (const [path, outcome] of Object.entries(outcomes)) {
      if (outcome !== expected) failures.push(outcome === 'allowed' || outcome === 'denied' ? `${verb} ${path}` : `cannot check ${path}: ${outcome}`);
    }
  };
  check(facts.files, 'denied', 'can write');
  check(facts.directories, 'denied', 'can create files in');
  check(facts.hidden, 'denied', 'can see');
  check(facts.writable, 'allowed', 'cannot write to');
  return failures;
}

function gatherFacts(spec: ProbeSpec): ProbeFacts {
  const create = (directory: string) => () => {
    const path = join(directory, `.sdlc-probe-${randomUUID()}`);
    closeSync(openSync(path, 'wx'));
    unlinkSync(path);
  };
  const each = (paths: string[], action: (path: string) => () => void) =>
    Object.fromEntries(paths.map(path => [path, attempt(action(path))]));
  let status: string | undefined;
  try { status = readFileSync('/proc/self/status', 'utf8'); } catch { /* Without the status, the probe fails. */ }
  const sudo = spawnSync('/usr/bin/sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 30_000 });
  return { user: userInfo().username, uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1, status,
    interfaces: Object.keys(networkInterfaces()).sort(), sudo: sudo.error ? null : sudo.status,
    // A write open of a running program can fail with ETXTBSY before the kernel checks the read-only mount.
    files: each(spec.readOnlyFiles, path => () => accessSync(path, constants.W_OK)),
    directories: each(spec.readOnlyDirectories, create),
    hidden: each(spec.hidden, path => () => { statSync(path); }),
    writable: each(spec.writable, create) };
}

function parseSpec(text: string): ProbeSpec {
  const value: unknown = JSON.parse(text);
  const strings = (item: unknown) => Array.isArray(item) && item.every(entry => typeof entry === 'string');
  const spec = value as ProbeSpec;
  if (typeof spec?.user !== 'string' || typeof spec.runner !== 'number' ||
      ![spec.readOnlyFiles, spec.readOnlyDirectories, spec.hidden, spec.writable].every(strings)) throw new Error('Invalid probe specification');
  return spec;
}

if (import.meta.main && process.argv[2] === 'probe') {
  const spec = parseSpec(process.argv[3] ?? '');
  const failures = probeFailures(spec, gatherFacts(spec));
  if (failures.length) {
    console.error(`The test sandbox is weaker than required:\n${failures.join('\n')}`);
    process.exitCode = 1;
  } else console.log('The test sandbox passed its isolation probe');
}
