#!/usr/bin/env node
// Minimal DeepSeek-like chat console for end-to-end humanization testing.
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const STATE_DIR = process.env.MOCK_STATE_DIR || "/tmp/wm-e2e";
mkdirSync(STATE_DIR, { recursive: true });

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>DeepSeek - Into the Unknown</title>
<style>body{font-family:Arial;margin:0}#hdr{height:48px;background:#fff;border-bottom:1px solid #eee}
#main{max-width:760px;margin:40px auto}textarea{width:100%;height:90px;font-size:15px;padding:10px;border-radius:12px;border:1px solid #ccc}
#send{margin-top:8px;padding:8px 18px;border-radius:18px;background:#4d6bfe;color:#fff;border:0;font-size:15px;cursor:pointer}
#send.disabled{background:#c9d0ff;cursor:default}.msg{margin:18px 0;white-space:pre-wrap}</style></head>
<body><div id="hdr">DeepSeek</div><div id="main">
<div id="messages"></div>
<textarea id="chat-input" placeholder="Message DeepSeek"></textarea>
<button id="send" aria-label="Send" class="disabled" type="button">Send</button>
</div>
<script type="text/javascript">
window.__probe = window.__probe || { keydowns: 0, shifts: 0, trust: [], mouse: [], typedEvents: 0 };
if (localStorage.getItem('userToken')) window.__probe.tokenRestored = true;
const ta = document.getElementById('chat-input'); const send = document.getElementById('send');
let busy = false;
function sync(){ send.className = (ta.value.trim() && !busy) ? '' : 'disabled'; }
ta.addEventListener('input', () => { window.__probe.typedEvents++; sync(); });
ta.addEventListener('keydown', (e) => {
  window.__probe.keydowns++; window.__probe.trust.push(e.isTrusted);
  if (e.key === 'Shift') window.__probe.shifts++;
  if (e.key === 'Enter' && !e.shiftKey && !busy && ta.value.trim()) { e.preventDefault(); submit(); }
});
document.addEventListener('mousemove', (e) => { window.__probe.mouseTrust = (window.__probe.mouseTrust || []).concat([e.isTrusted]).slice(-50); window.__probe.mouse.push([e.clientX, e.clientY]); if (window.__probe.mouse.length > 2000) window.__probe.mouse.shift(); });
let seenNav = false;
document.addEventListener('pointerdown', (e) => { if (!seenNav) { seenNav = true; window.__probe.note = 'pointer-event'; } });
async function submit(){
  if (busy) return; const text = ta.value; ta.value = ''; busy = true; sync();
  const box = document.createElement('div'); box.className = 'msg user'; box.textContent = text; document.getElementById('messages').appendChild(box);
  send.setAttribute('aria-label', 'Stop');
  let msg = null;
  try {
    const res = await fetch('/api/v0/chat/completion', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('userToken') }, body: JSON.stringify({ chat_session_id: 's1', prompt: text }) });
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; let answer = '';
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value);
      const lines = buf.split('\\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6); if (payload === '[DONE]') continue;
        const obj = JSON.parse(payload);
        if (obj.v !== undefined) { answer += obj.v; if (!msg) { msg = document.createElement('div'); msg.className = 'ds-markdown'; document.getElementById('messages').appendChild(msg); } msg.textContent = answer; }
      }
    }
  } catch (e) { console.error(e); }
  window.__probe.answer = (msg && msg.textContent) || ''; window.__probe.done = true;
  try { await fetch('/__probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...window.__probe, mouse: window.__probe.mouse }) }); } catch (e) {}
  busy = false; send.setAttribute('aria-label', 'Send'); sync();
}
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString();
  if (req.url === "/__probe" && req.method === "POST") {
    try { writeFileSync(path.join(STATE_DIR, "probe.json"), body); } catch {}
    res.writeHead(204); res.end(); return;
  }
  if (req.url === "/api/v0/chat/completion") {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    console.log("turn request tokenLen=", token.length, "bodyLen=", body.length);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const text = "The answer is 42.";
    for (const ch of text) { res.write(`data: ${JSON.stringify({ type: "text", v: ch })}\n\n`); await new Promise((r) => setTimeout(r, 25)); }
    res.write(`data: ${JSON.stringify({ type: "close" })}\n\ndata: [DONE]\n\n`); res.end(); return;
  }
  if (req.url === "/api/v0/users/current") {
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { token: "x" } } })); return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(HTML);
});
server.listen(Number(process.env.MOCK_PORT || 18090), "127.0.0.1", () => console.log("mock deepseek on", server.address().port));
