import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import process from 'node:process';
import GithubSlugger from 'github-slugger';
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ html: true });
const git = (args, cwd = process.cwd()) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const root = git(['rev-parse', '--show-toplevel']).trimEnd();
const tracked = new Set(git(['ls-files', '-z'], root).split('\0').filter(Boolean));
const directories = new Set();
for (const file of tracked) {
  for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
    directories.add(dir);
  }
}

const documents = new Map();
for (const file of [...tracked].filter((name) => /\.md$/i.test(name)).sort()) {
  const filename = posix.join(root, file);
  if (!lstatSync(filename).isFile()) continue;
  const source = readFileSync(filename, 'utf8');
  const slugger = new GithubSlugger();
  const anchors = new Set();
  const links = [];
  const tokens = markdown.parse(source, {});
  let line = 1;
  function collect(token) {
    if (token.map) line = token.map[0] + 1;
    if (token.type === 'link_open' || token.type === 'image') {
      links.push({ href: token.attrGet(token.type === 'image' ? 'src' : 'href'), line });
    }
    if (token.type === 'html_inline' || token.type === 'html_block') {
      for (const tag of token.content.matchAll(/<(a|img)\b[^>]*>/gi)) {
        for (const attr of tag[0].matchAll(/\s(href|src|id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
          const [, key, double, single] = attr;
          const value = double ?? single;
          if (/^(href|src)$/i.test(key)) links.push({ href: value, line });
          else anchors.add(value);
        }
      }
    }
    for (const child of token.children ?? []) collect(child);
  }
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'heading_open' && tokens[i + 1]?.type === 'inline') {
      const label = tokens[i + 1].children
        .filter((child) => child.type === 'text' || child.type === 'code_inline')
        .map((child) => child.content)
        .join('');
      anchors.add(slugger.slug(label));
    }
    collect(token);
  }
  documents.set(file, { anchors, links });
}

let checked = 0;
const errors = [];
for (const [file, { links }] of documents) {
  for (const { href, line } of links) {
    if (!href || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) continue;
    const hash = href.indexOf('#');
    try {
      const path = decodeURIComponent((hash < 0 ? href : href.slice(0, hash)).split('?')[0]);
      const anchor = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
      const target = path
        ? posix
            .normalize(
              path.startsWith('/') ? path.replace(/^\/+/, '') : posix.join(posix.dirname(file), path),
            )
            .replace(/\/$/, '') || '.'
        : file;
      checked++;
      if (!tracked.has(target) && !directories.has(target) && target !== '.') {
        errors.push([file, line, href, 'target is not tracked']);
      } else if (anchor && documents.has(target) && !documents.get(target).anchors.has(anchor)) {
        errors.push([file, line, href, 'Markdown anchor does not exist']);
      }
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      errors.push([file, line, href, 'invalid URL encoding']);
    }
  }
}
for (const [file, line, href, reason] of errors) {
  console.error([file + ':' + line, reason, href].join(' — '));
}
if (errors.length) process.exitCode = 1;
else
  process.stdout.write(
    'Checked ' + checked + ' local destinations in ' + documents.size + ' Markdown files.\n',
  );
