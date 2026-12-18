// API privada de Artist Manager Studio: guarda tus datos en Netlify Blobs.
// Solo responde si la petición trae la contraseña (variable AMS_PASSWORD).
import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

const H = { "cache-control": "no-store" };
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...H, "content-type": "application/json" } });
const hash = (s) => createHash("sha256").update(String(s)).digest();

async function wipe(store, prefix) {
  const { blobs } = await store.list({ prefix });
  await Promise.all(blobs.map((b) => store.delete(b.key)));
}

export default async (req) => {
  const pass = process.env.AMS_PASSWORD;
  if (!pass) {
    return json({ error: "config", message: "Falta la variable AMS_PASSWORD en Netlify (Site configuration → Environment variables)." }, 503);
  }
  if (!timingSafeEqual(hash(req.headers.get("x-ams-key") || ""), hash(pass))) return json({ error: "auth" }, 401);

  const url = new URL(req.url);
  const op = url.searchParams.get("op");
  const k = url.searchParams.get("k") || "";
  const rec = getStore({ name: "ams-records", consistency: "strong" });
  const bin = getStore({ name: "ams-blobs", consistency: "strong" });

  try {
    if (op === "ping") return json({ ok: true });
    if (op === "list") {
      const { blobs } = await rec.list();
      return json({ items: blobs.map((b) => ({ k: b.key, v: b.etag })) });
    }
    if (!k) return json({ error: "bad" }, 400);
    if (op === "get") {
      const r = await rec.getWithMetadata(k, { type: "text" });
      if (!r) return json({ error: "nf" }, 404);
      return json({ v: r.etag, data: r.data });
    }
    if (op === "put" && req.method === "PUT") {
      await rec.set(k, await req.text());
      const m = await rec.getMetadata(k);
      return json({ v: (m && m.etag) || String(Date.now()) });
    }
    if (op === "del" && req.method === "DELETE") {
      await rec.delete(k);
      await wipe(bin, k + "|");
      return json({ ok: true });
    }
    if (op === "blob") {
      const n = Number(url.searchParams.get("n") || 0);
      if (req.method === "PUT") {
        if (n === 0) await wipe(bin, k + "/");
        await bin.set(`${k}/${n}`, await req.arrayBuffer());
        return json({ ok: true });
      }
      const d = await bin.get(`${k}/${n}`, { type: "arrayBuffer" });
      if (!d) return json({ error: "nf" }, 404);
      return new Response(d, { headers: { ...H, "content-type": "application/octet-stream" } });
    }
  } catch (e) {
    return json({ error: "server", message: String((e && e.message) || e) }, 500);
  }
  return json({ error: "bad" }, 400);
};

export const config = { path: "/api/sync" };
