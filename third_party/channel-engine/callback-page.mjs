import { createHash } from 'node:crypto';

// TRAE sends credentials in the callback URL. Replace that history entry before
// rendering, and never interpolate account identity or tokens into the page.
const cleanup = 'history.replaceState(null,"","/authorized");';
const scriptHash = createHash('sha256').update(cleanup).digest('base64');
export function writeTraeLoginSuccess(res) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; base-uri 'none'; frame-ancestors 'none'`,
  });
  res.end(`<!doctype html><meta charset="utf-8"><script>${cleanup}</script><title>TRAE 授权成功</title><h1>TRAE 授权成功</h1><p>可以关闭此页面，返回白饭鱼账号页。</p>`);
}
