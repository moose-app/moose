import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../.github/check-migrations.sh', import.meta.url));
// Without the developer's git config: signing or hooks would get in the way.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

describe('check-migrations.sh', () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env });
  const write = (name: string, sql: string) => writeFileSync(join(dir, 'migrations', name), sql);
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'c');
  };
  const check = () => spawnSync(script, ['base'], { cwd: dir, env, encoding: 'utf8' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moose-migrations-'));
    git('init', '-q', '-b', 'base');
    mkdirSync(join(dir, 'migrations'));
    write('1_a.sql', 'CREATE TABLE a (id int);\n');
    write('README.md', 'rules\n');
    commit();
    git('checkout', '-qb', 'change');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes a new file, an edit of it, and the rules file', () => {
    write('2_b.sql', 'SELECT 1;\n');
    commit();
    write('2_b.sql', 'SELECT 2;\n');
    write('README.md', 'new rules\n');
    commit();
    expect(check().status).toBe(0);
  });

  it.each([
    ['an edit', () => write('1_a.sql', 'CREATE TABLE a (id text);\n'), 'migrations/1_a.sql'],
    ['a deletion', () => rmSync(join(dir, 'migrations/1_a.sql')), 'migrations/1_a.sql'],
    ['a rename', () => git('mv', 'migrations/1_a.sql', 'migrations/3_a.sql'), 'migrations/1_a.sql'],
  ])('fails %s of a file the base has', (_, change, line) => {
    change();
    commit();
    const { status, stderr } = check();
    expect(status).toBe(1);
    expect(stderr).toContain(line);
  });

  it('keeps failing after it got into the base, and passes once the file is restored', () => {
    const first = readFileSync(join(dir, 'migrations/1_a.sql'), 'utf8');
    git('checkout', '-q', 'base');
    write('1_a.sql', 'SELECT 1;\n');
    commit();
    write('2_b.sql', 'SELECT 1;\n');
    commit();
    expect(check().status).toBe(1);
    write('1_a.sql', first);
    commit();
    expect(check().status).toBe(0);
  });

  it('accepts the repairs that .github/migration-exceptions names', () => {
    write('1_a.sql', 'SELECT 1;\n');
    mkdirSync(join(dir, '.github'));
    const now = git('hash-object', 'migrations/1_a.sql').toString().trim();
    const except = (line: string) => {
      writeFileSync(join(dir, '.github/migration-exceptions'), line);
      commit();
      return check().status;
    };
    expect(except(`migrations/1_a.sql ${now}\n`)).toBe(0);
    rmSync(join(dir, 'migrations/1_a.sql'));
    expect(except(`migrations/1_a.sql ${now}\n`)).toBe(1);
    expect(except('migrations/1_a.sql removed\n')).toBe(0);
  });

  it('ignores what the base gained after the branch left it', () => {
    git('checkout', '-q', 'base');
    write('2_b.sql', 'SELECT 1;\n');
    commit();
    git('checkout', '-q', 'change');
    expect(check().status).toBe(0);
  });

  it('fails when the base is unknown', () => {
    expect(spawnSync(script, ['no-such-ref'], { cwd: dir, env }).status).not.toBe(0);
  });
});
