import http from "node:http";
import postbackHandler from "./api/postback.js";

const PORT = process.env.PORT || 3000;

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  // Parse query into req.query (Vercel-compatible)
  const query = {};
  for (const [k, v] of urlObj.searchParams.entries()) {
    query[k] = v;
  }
  req.query = query;

  // Read body for POST/PUT/PATCH
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    req.body = Buffer.concat(chunks).toString("utf8");
  }

  // Attach Express/Vercel-style helpers
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    if (!res.headersSent) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(data));
    return res;
  };
  res.send = (body) => {
    if (!res.headersSent && typeof body === "string") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }
    res.end(body);
    return res;
  };

  if (urlObj.pathname === "/api/postback" || urlObj.pathname === "/api/postback.js") {
    return postbackHandler(req, res);
  }

  if (urlObj.pathname === "/health") {
    return res.status(200).json({ ok: true, service: "rqa-affiliate-postback" });
  }

  res.status(404).json({ ok: false, error: "Not Found" });
});

server.listen(PORT, () => {
  console.log(`Server listening on ${PORT}`);
});
