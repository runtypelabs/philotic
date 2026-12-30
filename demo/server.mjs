import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { deliberate } from "./jury.mjs";

const asset = (name) => readFile(new URL(name, import.meta.url), "utf8");
const [template, style, script] = await Promise.all(
  ["index.html", "terminal.css", "terminal.mjs"].map(asset),
);
const runs = [await deliberate(), await deliberate(true)];
const html = template
  .replace("/* STYLE */", () => style)
  .replace("/* RUNS */", () => JSON.stringify(runs).replaceAll("<", "\\u003c"))
  .replace("/* SCRIPT */", () => script);

if (process.argv.includes("--export")) {
  await writeFile(new URL("../12AngryAgents.html", import.meta.url), html);
  console.log("Open 12AngryAgents.html in a browser. No server needed.");
} else {
  const server = createServer((req, res) => {
    if (req.url !== "/" || req.method !== "GET")
      return res.writeHead(404).end();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
  });
  server.listen(Number(process.env.PORT || 4173), "127.0.0.1", () => {
    console.log(
      "12AngryAgents · http://127.0.0.1:" + server.address().port + "/",
    );
  });
}
