import express from "express";
import { snapshot } from "./risk.js";

const app = express();
const subs = new Set<any>();

app.get("/", (_q, r) =>
  r.type("html").send(`<!doctype html><meta charset=utf-8><title>bot</title>
<style>body{background:#0b0b0b;color:#ddd;font:13px ui-monospace;margin:20px}
td,th{padding:4px 10px;border-bottom:1px solid #222;text-align:left}</style>
<h2 id=h>--</h2><pre id=s></pre><table id=t></table>
<script>const e=new EventSource("/stream");
e.onmessage=m=>{const d=JSON.parse(m.data);
h.textContent="$"+d.price.toFixed(9)+" | prog "+(d.progress*100).toFixed(1)+"% | ratio "+(d.ratio.ratio==null?"-":d.ratio.ratio.toFixed(1));
s.textContent=JSON.stringify(d,null,1);
t.innerHTML=d.rows.map(r=>"<tr><td>"+r.label+"</td><td>"+r.n+"</td><td>"+r.net.toFixed(4)+"</td></tr>").join("")}</script>`)
);

app.get("/stream", async (q, r) => {
  r.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  subs.add(r);
  q.on("close", () => subs.delete(r));
  r.write(`data: ${JSON.stringify(await snapshot())}\n\n`);
});

app.get("/api/state", async (_q, r) => r.json(await snapshot()));

export async function push() {
  const s = await snapshot();
  for (const c of subs) c.write(`data: ${JSON.stringify(s)}\n\n`);
}

export const serve = (p = 7777) => app.listen(p, "127.0.0.1", () => console.log(`http://127.0.0.1:${p}`));
