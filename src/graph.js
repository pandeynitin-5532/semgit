'use strict';

const http = require('node:http');
const { commitGraph } = require('./repository');

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>SemGit Commit Graph</title>
  <style>
    :root { font: 15px/1.5 system-ui, sans-serif; color: #e6edf3; background: #0d1117; }
    body { margin: 0; }
    header { position: sticky; top: 0; padding: 18px max(24px, calc((100vw - 980px) / 2)); background: #161b22; border-bottom: 1px solid #30363d; z-index: 1; }
    h1 { margin: 0; font-size: 20px; }
    main { max-width: 980px; margin: 28px auto; padding: 0 24px; }
    #graph { display: grid; gap: 14px; }
    .commit { position: relative; border: 1px solid #30363d; border-radius: 9px; background: #161b22; padding: 16px 18px 16px 25px; }
    .commit::before { content: ""; position: absolute; left: 10px; top: 20px; width: 9px; height: 9px; border-radius: 50%; background: #58a6ff; box-shadow: 0 0 0 3px #1f6feb33; }
    .subject { margin: 0 0 5px; font-size: 16px; overflow-wrap: anywhere; }
    .meta, .parents { color: #8b949e; font-size: 13px; overflow-wrap: anywhere; }
    .hash { color: #79c0ff; font-family: ui-monospace, monospace; }
    .refs { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
    .ref { padding: 1px 8px; border-radius: 12px; color: #d2a8ff; background: #8957e533; font-size: 12px; }
    .parents a { color: #79c0ff; margin-right: 10px; }
    #message { color: #8b949e; }
    @media (max-width: 600px) { header { padding: 14px 18px; } main { margin: 18px auto; padding: 0 14px; } }
  </style>
  <script src="/app.js" defer></script>
</head>
<body>
  <header><h1>SemGit Commit Graph</h1></header>
  <main><p id="message">Loading commits…</p><section id="graph" aria-live="polite"></section></main>
</body>
</html>`;

const app = `'use strict';
const graph = document.getElementById('graph');
const message = document.getElementById('message');
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
async function load() {
  try {
    const response = await fetch('/api/commits');
    if (!response.ok) throw new Error('Request failed: ' + response.status);
    const commits = await response.json();
    message.textContent = commits.length ? commits.length + ' reachable commits' : 'No commits yet';
    for (const commit of commits) {
      const card = element('article', 'commit');
      card.id = 'commit-' + commit.hash;
      card.append(element('h2', 'subject', commit.message));
      card.append(element('div', 'hash', commit.hash));
      card.append(element('div', 'meta', commit.author + ' · ' + commit.timestamp));
      if (commit.refs.length) {
        const refs = element('div', 'refs');
        for (const ref of commit.refs) refs.append(element('span', 'ref', ref));
        card.append(refs);
      }
      if (commit.parents.length) {
        const parents = element('div', 'parents');
        parents.append(document.createTextNode('Parents: '));
        for (const hash of commit.parents) {
          const link = element('a', '', hash.slice(0, 10));
          link.href = '#commit-' + hash;
          link.title = hash;
          parents.append(link);
        }
        card.append(parents);
      }
      graph.append(card);
    }
  } catch (error) {
    message.textContent = 'Could not load commits: ' + error.message;
  }
}
load();
`;

function createGraphServer(root) {
  return http.createServer((request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' });
      response.end('Method not allowed');
      return;
    }
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (requestUrl.pathname === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(page);
      return;
    }
    if (requestUrl.pathname === '/app.js') {
      response.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; connect-src 'self'",
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(app);
      return;
    }
    if (requestUrl.pathname === '/api/commits') {
      try {
        const content = JSON.stringify(commitGraph(root));
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(content);
      } catch (error) {
        response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
  });
}

module.exports = { createGraphServer };
