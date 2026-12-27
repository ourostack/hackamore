// Stands in for github.com's release links on a throwaway Mac: real release files, and a "latest" that moves on.
// A plan is the tag each request for the latest release gets, in order; the last one stays.
import https from 'node:https';
import fs from 'node:fs';
const [, , cert, key, files] = process.argv; let plan = ['v0.1.475']; let gone = false; let swapped = null; let log = [];
const next = () => (plan.length > 1 ? plan.shift() : plan[0]); const B = '/ourostack/hackamore/releases';
https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (q, s) => {
  const u = new URL(q.url, 'https://' + q.headers.host); const p = u.pathname;
  if (p === '/_plan') { plan = u.searchParams.get('tags').split(','); gone = u.searchParams.get('gone') === '1'; swapped = u.searchParams.get('swapped'); log = []; return s.end('ok'); }
  if (p === '/_log') return s.end(JSON.stringify(log));
  const note = (x) => log.push(q.method + ' ' + q.headers.host + p.replace(B, '') + ' -> ' + x);
  const go = (to) => { note('302 ' + to.replace(B, '')); s.writeHead(302, { location: 'https://github.com' + to }); s.end(); };
  if (p === B + '/latest') return go(B + '/tag/' + next());
  let m = /\/releases\/latest\/download\/([\w.-]+)$/.exec(p); if (m) return go(B + '/download/' + next() + '/' + m[1]);
  if (/^\/repos\/ourostack\/hackamore\/releases\/latest$/.test(p)) { const t = next(); note('api ' + t); s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify({ tag_name: t, assets: ['json', 'tgz'].map((e) => ({ name: 'ouro-reins-agent.' + e, browser_download_url: 'https://github.com' + B + '/download/' + t + '/ouro-reins-agent.' + e })) })); }
  if (p.startsWith(B + '/tag/')) { note('200'); return s.end('<html></html>'); }
  m = /\/releases\/download\/([\w.-]+)\/([\w.-]+)$/.exec(p);
  if (m) { const t = swapped && m[2].endsWith('.tgz') ? swapped : m[1]; const f = files + '/' + t + '/' + m[2]; if (!(gone && m[2].endsWith('.tgz')) && fs.existsSync(f)) { note('200' + (t !== m[1] ? ' (bytes of ' + t + ')' : '')); return s.end(fs.readFileSync(f)); } }
  note('404'); s.writeHead(404); s.end('Not Found');
}).listen(443, '127.0.0.1');
