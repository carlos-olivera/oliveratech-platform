import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('check-links.js', import.meta.url));

test('tracks GitHub headings, images and references; rejects only broken local destinations', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'check-links-'));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const run = () => spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  try {
    git('init', '-q');
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(
      join(cwd, 'docs', 'guide.es.md'),
      '## Administración → web\n\n## A\n\n## A\n\n<a name="manual"></a>\n',
    );
    writeFileSync(join(cwd, 'docs', 'banner.svg'), '<svg/>');
    const links = [
      '[Guide](docs/guide.es.md#administraci%C3%B3n--web)',
      '[Repeated heading][repeat]',
      '',
      '[repeat]: docs/guide.es.md#a-1',
      '',
      '<a href="docs/guide.es.md#manual"><img src="docs/banner.svg"></a>',
      '<https://example.invalid>',
      '',
      '\x60\x60\x60md',
      '[Ignored](untracked.txt)',
      '\x60\x60\x60',
      '',
    ].join('\n');
    writeFileSync(join(cwd, 'README.md'), links);
    git('add', '.');
    assert.equal(run().status, 0);
    writeFileSync(
      join(cwd, 'README.md'),
      links + '\n[Broken](missing.md)\n[Wrong](docs/guide.es.md#administracion-web)\n',
    );
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /target is not tracked.*missing\.md/);
    assert.match(bad.stderr, /Markdown anchor does not exist.*administracion-web/);
    assert.doesNotMatch(bad.stderr, /untracked\.txt|example\.invalid/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
