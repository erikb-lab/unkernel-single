// Wisp v1 server (TCP + UDP) for the guest's internet in unkernel.html. Accepts any origin (the page runs
// from file:// and from any host). Set KEY to require wss://host/<KEY>. Packet: type u8, stream u32 LE, payload.
import http from "node:http";
import net from "node:net";
import dgram from "node:dgram";
import { WebSocketServer } from "ws";

const CREDIT = 256, KEY = process.env.KEY || "", PORT = +process.env.PORT || 6680;
const pkt = (t, sid, p = Buffer.alloc(0)) => { const b = Buffer.alloc(5 + p.length); b[0] = t; b.writeUInt32LE(sid, 1); p.copy(b, 5); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const blocked = (h) => /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1|fe80|fc|fd)/i.test(h);

const server = http.createServer((_, res) => { res.end("wisp server\n"); });
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1 << 24 });
server.on("upgrade", (req, sock, head) => {
	if (KEY && req.url.split("?")[0].replace(/\/+$/, "") !== "/" + KEY) { sock.destroy(); return; }
	wss.handleUpgrade(req, sock, head, (ws) => conn(ws));
});

function conn(ws) {
	const streams = new Map();
	const send = (b) => { if (ws.readyState === 1) ws.send(b); };
	const end = (sid, reason, notify) => {
		const s = streams.get(sid); if (!s) return; streams.delete(sid);
		try { s.sock ? s.sock.destroy() : s.udp.close(); } catch {}
		if (notify) send(pkt(0x04, sid, Buffer.from([reason])));
	};
	send(pkt(0x03, 0, u32(CREDIT)));
	ws.on("message", (m) => {
		if (m.length < 5) return;
		const t = m[0], sid = m.readUInt32LE(1), body = m.subarray(5);
		if (t === 0x01 && body.length >= 3) {
			const kind = body[0], port = body.readUInt16LE(1), host = body.subarray(3).toString();
			if (blocked(host)) return send(pkt(0x04, sid, Buffer.from([0x48])));
			if (kind === 1) {
				const sock = net.connect({ host, port });
				const s = { sock, n: 0 }; streams.set(sid, s);
				sock.setNoDelay(true);
				sock.on("data", (d) => { for (let o = 0; o < d.length; o += 16384) send(pkt(0x02, sid, d.subarray(o, o + 16384))); });
				sock.on("end", () => end(sid, 0x02, true));
				sock.on("error", () => end(sid, 0x42, true));
				sock.setTimeout(0);
			} else {
				const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
				const s = { udp, n: 0, host, port }; streams.set(sid, s);
				udp.on("message", (d) => send(pkt(0x02, sid, d)));
				udp.on("error", () => end(sid, 0x03, true));
			}
		} else if (t === 0x02) {
			const s = streams.get(sid); if (!s) return;
			if (s.sock) s.sock.write(Buffer.from(body)); else s.udp.send(body, s.port, s.host);
			if (++s.n >= CREDIT / 2) { s.n = 0; send(pkt(0x03, sid, u32(CREDIT))); }
		} else if (t === 0x04) end(sid, 0x02, false);
	});
	const clean = () => { for (const sid of [...streams.keys()]) end(sid, 0x02, false); };
	ws.on("close", clean); ws.on("error", clean);
}
server.listen(PORT, () => console.log(`wisp server on :${PORT}`));
