/** Reproduce the pinned standalone artifacts without installing/mounting OFM. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'PROVENANCE.json')));
const hash = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
for (const [f, expected] of Object.entries(manifest.files)) if (hash(path.join(root, f)) !== expected) throw new Error('引擎完整性不符：' + f);
const from = process.argv.indexOf('--from');
if (from >= 0) {
  const upstream = path.resolve(process.argv[from + 1]);
  if (execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== manifest.commit) throw new Error('上游提交不符');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-rebuild-'));
  try {
    for (const [f, original] of Object.entries(manifest.original)) {
      const source = path.join(upstream, original.path);
      if (hash(source) !== original.sha256) throw new Error('上游输入不符：' + f);
      fs.mkdirSync(path.dirname(path.join(scratch, f)), { recursive: true });
      if (/\.[cm]?js$/.test(f)) fs.writeFileSync(path.join(scratch, f), fs.readFileSync(source, 'utf8').replace(/\r\n/g, '\n'));
      else fs.copyFileSync(source, path.join(scratch, f));
    }
    execFileSync('git', ['-C', scratch, 'init', '-q']);
    execFileSync('git', ['-C', scratch, '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', path.join(root, 'ADAPTATION.patch')]);
    const bizPath = path.join(scratch, 'business.mjs');
    fs.writeFileSync(bizPath, fs.readFileSync(bizPath, 'utf8').replace(/^var GEMINI_DEFAULT_CLIENT_(ID|SECRET) = "[^"]*";$/gm, 'var GEMINI_DEFAULT_CLIENT_$1 = "";'));
    for (const f of Object.keys(manifest.original)) if (hash(path.join(scratch, f)) !== manifest.files[f]) throw new Error('复现结果不符：' + f);
    console.log('固定上游输入 + 局部适配：产物逐字节复现一致');
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
console.log('渠道引擎源码与运行产物完整性通过');
