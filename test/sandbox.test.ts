import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { checkedPath, collectCoverage, probeFailures, readUntrusted, sandboxArguments, sandboxFromEnvironment, type ProbeFacts,
  type ProbeSpec } from '../src/sandbox.ts';

test('the sandbox is configured only from a plain user name and plain absolute paths', () => {
  assert.equal(sandboxFromEnvironment({}), undefined);
  assert.deepEqual(sandboxFromEnvironment({ SDLC_TEST_USER: 'sdlc-test' }),
    { user: 'sdlc-test', root: '/srv/sdlc-test', sudo: '/usr/bin/sudo' });
  assert.deepEqual(sandboxFromEnvironment({ SDLC_TEST_USER: 'sdlc-test', SDLC_TEST_ROOT: '/srv/other', SDLC_TEST_SUDO: '/opt/fake/sudo' }),
    { user: 'sdlc-test', root: '/srv/other', sudo: '/opt/fake/sudo' });
  assert.throws(() => sandboxFromEnvironment({ SDLC_TEST_USER: 'root;id' }), /plain system user name/);
  // systemd reads a space as a list separator and ':', '-', or '+' as options, so such paths never reach a property.
  // A long path that fails at its end must not backtrack exponentially.
  for (const path of ['relative', '/srv/a b', '/srv/a:b', '/-srv', '/+srv', '/srv/../etc', '/srv/./x', '/srv/$HOME', '/srv//x',
    `/${'a'.repeat(64)}:`]) {
    assert.throws(() => checkedPath(path), /cannot use the path/, path);
  }
  for (const path of ['/', '/srv/', '/home/runner/work/repo/repo/source', '/opt/hostedtoolcache/node/24.8.0/x64/bin']) {
    assert.equal(checkedPath(path), path);
  }
});

test('a sandboxed command runs as the test user with a read-only system, hidden homes, and no network', () => {
  const sandbox = { user: 'sdlc-test', root: '/srv/sdlc-test', sudo: '/usr/bin/sudo' };
  const plan = { unit: 'sdlc-tests-1', cwd: '/home/runner/work/r/r/source', readOnly: ['/home/runner/work/r/r/source'],
    writable: ['/srv/sdlc-test/1-raw', '/srv/sdlc-test/1-tap'], environment: { PATH: '/usr/bin', HOME: '/tmp' } };
  const args = sandboxArguments(sandbox, plan, ['/opt/node', '--test', 'test/${HOME}.test.ts'], 1_500);
  const end = args.indexOf('--');
  assert.deepEqual(args.slice(0, 2), ['-n', '/usr/bin/systemd-run']);
  assert.deepEqual(args.slice(end + 1), ['/opt/node', '--test', 'test/${HOME}.test.ts']);
  const options = args.slice(2, end);
  for (const option of ['--pipe', '--wait', '--expand-environment=no', '--unit=sdlc-tests-1', '--uid=sdlc-test',
    '--gid=sdlc-test', '--working-directory=/home/runner/work/r/r/source', '--setenv=HOME=/tmp', '--setenv=PATH=/usr/bin']) {
    assert.ok(options.includes(option), option);
  }
  // A failed unit must stay loaded until the validator reads its result.
  assert.ok(!options.includes('--collect'));
  const properties = options.flatMap((option, index) => options[index - 1] === '--property' ? [option] : []);
  for (const property of ['ProtectSystem=strict', 'ProtectHome=tmpfs', 'BindReadOnlyPaths=/home/runner/work/r/r/source',
    'ReadWritePaths=/srv/sdlc-test/1-raw /srv/sdlc-test/1-tap', 'PrivateTmp=yes', 'PrivateNetwork=yes', 'PrivateDevices=yes',
    'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'RestrictSUIDSGID=yes', 'ProtectProc=invisible',
    'KillMode=control-group', 'RuntimeMaxSec=1.5s', 'TimeoutStopSec=10s']) {
    assert.ok(properties.includes(property), property);
  }
  assert.throws(() => sandboxArguments(sandbox, { ...plan, readOnly: ['/home/runner/my repo'] }, ['/opt/node'], 1_500),
    /cannot use the path/);
});

const spec: ProbeSpec = { user: 'sdlc-test', runner: 1001, readOnlyFiles: ['/w/source/test/a.test.ts', '/opt/node'],
  readOnlyDirectories: ['/w/source', '/usr/local/bin'], hidden: ['/w/control'], writable: ['/srv/sdlc-test/1-raw'] };
const status = 'Name:\tnode\nGroups:\t999 \nNoNewPrivs:\t1\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\n' +
  'CapEff:\t0000000000000000\nCapBnd:\t000001ffffffffff\nCapAmb:\t0000000000000000\n';
const isolated: ProbeFacts = { user: 'sdlc-test', uid: 999, gid: 999, status, interfaces: ['lo'], sudo: 1,
  files: { '/w/source/test/a.test.ts': 'denied', '/opt/node': 'denied' },
  directories: { '/w/source': 'denied', '/usr/local/bin': 'denied' }, hidden: { '/w/control': 'denied' },
  writable: { '/srv/sdlc-test/1-raw': 'allowed' } };

test('the sandbox probe fails closed for each missing isolation property', () => {
  assert.deepEqual(probeFailures(spec, isolated), []);
  assert.deepEqual(probeFailures(spec, { ...isolated, status: status.replace('Groups:\t999 ', 'Groups:\t') }), []);
  const cases: [Partial<ProbeFacts>, string][] = [
    [{ user: 'runner', uid: 1001 }, 'runs as runner (uid 1001), not as the unprivileged user sdlc-test'],
    [{ uid: 0 }, 'runs as sdlc-test (uid 0), not as the unprivileged user sdlc-test'],
    [{ status: undefined }, 'cannot read its process status'],
    [{ status: status.replace('CapEff:\t0000000000000000', 'CapEff:\t0000000000000400') }, 'has capabilities in CapEff'],
    [{ status: status.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0') }, 'can gain privileges'],
    [{ status: status.replace('Groups:\t999 ', 'Groups:\t999 27 118') }, 'belongs to other groups: 999 27 118'],
    [{ interfaces: ['eth0', 'lo'] }, 'has network interfaces: eth0 lo'],
    [{ sudo: 0 }, 'can run sudo'],
    [{ files: { ...isolated.files, '/opt/node': 'allowed' } }, 'can write /opt/node'],
    [{ directories: { ...isolated.directories, '/w/source': 'allowed' } }, 'can create files in /w/source'],
    [{ hidden: { '/w/control': 'allowed' } }, 'can see /w/control'],
    [{ writable: { '/srv/sdlc-test/1-raw': 'denied' } }, 'cannot write to /srv/sdlc-test/1-raw'],
    [{ files: { ...isolated.files, '/opt/node': 'EIO' } }, 'cannot check /opt/node: EIO'],
  ];
  for (const [change, failure] of cases) assert.deepEqual(probeFailures(spec, { ...isolated, ...change }), [failure], failure);
});

test('the probe entry point fails closed outside a sandbox and rejects an invalid specification', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-probe-'));
  try {
    // Where a copy of Node can start, the probe runs from it, so that program is busy while the probe checks it. A write open
    // then fails with ETXTBSY on Linux, which is not a denial. A Node build that loads a shared libnode cannot start from a
    // copy, so there the probe checks the copy without running it.
    const node = join(directory, 'node');
    copyFileSync(process.execPath, node);
    chmodSync(node, 0o755);
    const program = spawnSync(node, ['-e', '0']).status === 0 ? node : process.execPath;
    const loop = join(directory, 'loop');
    symlinkSync(loop, loop);
    // The fixture may itself run in the test sandbox as the test user, so the runner is the user of this process.
    const own = { ...spec, runner: process.getuid?.() ?? -1, readOnlyFiles: [node, loop], readOnlyDirectories: [directory],
      hidden: [join(directory, 'missing')], writable: [directory] };
    const result = spawnSync(program, [resolve('src/sandbox.ts'), 'probe', JSON.stringify(own)], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^The test sandbox is weaker than required:\nruns as /);
    assert.ok(result.stderr.includes(`\ncan write ${node}\n`), result.stderr);
    assert.ok(result.stderr.includes(`\ncan create files in ${directory}\n`));
    // A missing hidden path is denied, and an error that is not a denial proves nothing.
    assert.ok(!result.stderr.includes('can see') && result.stderr.includes(`\ncannot check ${loop}: ELOOP\n`), result.stderr);
    assert.deepEqual(readdirSync(directory).sort(), ['loop', 'node']);
    const invalid = spawnSync(process.execPath, [resolve('src/sandbox.ts'), 'probe', '{"user":"sdlc-test"}'], { encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid probe specification/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('raw coverage is collected only from regular V8 coverage files within fixed limits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-collect-'));
  try {
    const raw = join(directory, 'raw');
    mkdirSync(raw);
    writeFileSync(join(raw, 'coverage-12-1798647833164-0.json'), '{"result":[]}');
    writeFileSync(join(raw, 'coverage-13-1798647833165-1.json'), '{"result":[1]}');
    const destination = join(directory, 'trusted');
    mkdirSync(destination);
    writeFileSync(join(destination, 'coverage-1-1-1.json'), 'stale');
    assert.equal(collectCoverage(raw, destination), 2);
    assert.deepEqual(readdirSync(destination), ['coverage-12-1798647833164-0.json', 'coverage-13-1798647833165-1.json']);
    assert.equal(readFileSync(join(destination, 'coverage-13-1798647833165-1.json'), 'utf8'), '{"result":[1]}');
    assert.throws(() => collectCoverage(raw, destination, { files: 1, bytes: 100, total: 100 }), /more than 1 entries/);
    assert.throws(() => collectCoverage(raw, destination, { files: 9, bytes: 13, total: 100 }), /not a regular file within 13 bytes/);
    assert.throws(() => collectCoverage(raw, destination, { files: 9, bytes: 100, total: 20 }), /exceeds 20 bytes/);
    // A test can link a raw file to a file that only the trusted user may read; the reader never follows it.
    const secret = join(directory, 'secret.json');
    writeFileSync(secret, '{"result":[]}');
    for (const [name, create] of [['coverage-14-1-0.json', (path: string) => symlinkSync(secret, path)],
      ['coverage-15-1-0.json', (path: string) => mkdirSync(path)], ['notes.txt', (path: string) => writeFileSync(path, '')]] as const) {
      const unexpected = join(directory, `unexpected-${name}`);
      mkdirSync(unexpected);
      create(join(unexpected, name));
      assert.throws(() => collectCoverage(unexpected, destination), new RegExp(`unexpected entry: "${name.replaceAll('.', '\\.')}"`));
    }
    symlinkSync(raw, join(directory, 'linked'));
    assert.throws(() => collectCoverage(join(directory, 'linked'), destination), /not a directory/);
    assert.equal(readUntrusted(join(directory, 'missing.tap'), 10), undefined);
    symlinkSync(secret, join(directory, 'linked.tap'));
    assert.throws(() => readUntrusted(join(directory, 'linked.tap'), 100), /Cannot read the test output .*linked\.tap: ELOOP/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
