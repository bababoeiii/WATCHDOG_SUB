// IP watch: this machine's public and LAN IP addresses, sent to the main server only when they
// change, and encrypted for the main server's IP-watch public key. The main server stores the
// records but can't read them: only the owners' key opens them (on the website).
//
//   public IPv4 / IPv6  the address the main server sees our reports come from (it answers with
//                       it), plus api.ipify.org / api6.ipify.org for the other protocol (every
//                       10 minutes). A private address (same LAN / VPN as the main server) is not
//                       counted as public: then both come from ipify.
//   LAN                 the IPv4 addresses of the network interfaces (not loopback, Docker, VM taps).
//
// The main server's answer carries the key ({ pub, kid, seen }); without it (no key set on the
// website yet) nothing is collected or sent. .ipwatch-state.json keeps a fingerprint of what was
// sent last, so a restart doesn't send (or announce) the same addresses again.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";

const INFO = "watchdog-ipwatch-v1";
const SKIP_IFACE = /^(lo|docker\d*|veth|br-|virbr|tap|fwbr|fwpr|fwln|vnet|cni|flannel|cali|kube-|podman)/;

const PRIVATE = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) PRIVATE.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) PRIVATE.addSubnet(a, p, "ipv6");

/** "1.2.3.4" → { family: 4, ip }, also from "::ffff:1.2.3.4"; null if not an address. */
export function parseIp(s) {
  s = String(s || "").trim().replace(/^::ffff:(?=\d+\.)/i, "");
  const f = net.isIP(s);
  return f ? { family: f, ip: s } : null;
}
export const isPublic = (p) => Boolean(p) && !PRIVATE.check(p.ip, p.family === 4 ? "ipv4" : "ipv6");

/** IPv4 addresses of the real network interfaces, sorted. */
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (SKIP_IFACE.test(name)) continue;
    for (const a of list || []) {
      const fam = a.family === 4 || a.family === "IPv4" ? 4 : 6;
      if (a.internal || fam !== 4 || a.address.startsWith("169.254.")) continue;
      out.push({ iface: name, addr: a.address });
    }
  }
  return out.sort((x, y) => (x.iface + x.addr < y.iface + y.addr ? -1 : 1));
}

// ---------------------------------------------------------------- encryption (same as the main server's ipwatch.js)
const b64 = (buf) => Buffer.from(buf).toString("base64");
const rawPublic = (key) => Buffer.from(key.export({ format: "jwk" }).x, "base64url");
const publicFromRaw = (raw) => crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
const keyId = (raw) => crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);

/** Encrypt for the holder of the private key: ephemeral X25519 → HKDF-SHA256 → AES-256-GCM. */
export function seal(publicKeyB64, obj) {
  const rpk = Buffer.from(String(publicKeyB64), "base64");
  const eph = crypto.generateKeyPairSync("x25519");
  const epk = rawPublic(eph.publicKey);
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(rpk) });
  const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([epk, rpk]), INFO, 32));
  const kid = keyId(rpk);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(`${INFO}|${kid}`));
  const ct = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return { v: 1, kid, epk: b64(epk), iv: b64(iv), ct: b64(ct), tag: b64(c.getAuthTag()) };
}

const fingerprint = (x) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");

export class IpWatcher {
  /**
   * @param o.stateFile    where the fingerprint of the last record is kept
   * @param o.lookupUrls   { 4: url, 6: url } that answer with the caller's address ("" = don't ask)
   * @param o.lookupEveryMs, o.fetch, o.interfaces (tests), o.log
   */
  constructor(o = {}) {
    this.stateFile = o.stateFile;
    this.urls = { 4: o.lookupUrls?.[4] ?? "https://api.ipify.org", 6: o.lookupUrls?.[6] ?? "https://api6.ipify.org" };
    this.every = o.lookupEveryMs ?? 10 * 60_000;
    this.fetch = o.fetch || ((...a) => fetch(...a));
    this.interfaces = o.interfaces || (() => os.networkInterfaces());
    this.log = o.log || (() => {});
    this.key = null; // { pub, kid } from the main server
    this.seen = null; // { family, ip } the main server saw
    this.looked = { 4: null, 6: null }; // from the lookup services (last good answer)
    this.lookedAt = 0;
    this.lookup = null; // running lookup (promise)
    this.state = this.readState();
  }

  readState() {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      return s && typeof s === "object" ? s : {};
    } catch {
      return {};
    }
  }

  /** The main server's answer to a report: its key and the address it saw (or nothing: no key set). */
  onAnswer(info) {
    if (!info || typeof info.pub !== "string" || !/^[0-9a-f]{16}$/.test(String(info.kid))) {
      this.key = null;
      return;
    }
    if (!this.key) this.log("IP watch is on (the main server has a key): addresses are sent encrypted when they change");
    this.key = { pub: info.pub, kid: info.kid };
    let seen = parseIp(info.seen);
    if (!isPublic(seen)) seen = null;
    if (seen && this.seen?.family !== seen.family) this.lookedAt = 0; // the other protocol may now be missing
    this.seen = seen;
    if (seen) this.looked[seen.family] = seen.ip; // also kept for when reports switch protocol
    this.refresh();
  }

  /** Families the main server can't tell us: ask the lookup services (every 10 minutes). */
  refresh() {
    if (!this.key || this.lookup || Date.now() - this.lookedAt < this.every) return;
    this.lookup = (async () => {
      const want = [4, 6].filter((f) => this.seen?.family !== f && this.urls[f]);
      await Promise.all(want.map(async (f) => {
        try {
          const r = await this.fetch(this.urls[f], { signal: AbortSignal.timeout(5000) });
          const p = r.ok ? parseIp((await r.text()).slice(0, 100)) : null;
          if (p && p.family === f && isPublic(p)) this.looked[f] = p.ip;
        } catch {
          /* no IPv6 here, or the service is unreachable: keep the last answer */
        }
      }));
      this.lookedAt = Date.now();
      this.lookup = null;
    })();
  }

  snapshot() {
    const pub = { v4: null, v6: null };
    for (const f of [4, 6]) pub[`v${f}`] = this.looked[f];
    return { public: pub, lan: lanAddresses(this.interfaces()) };
  }

  /**
   * What to add to this report: { sealed, public_changed, first } when the addresses changed since
   * the last record for this key, else null. Waits for the first lookup, so it doesn't send twice.
   */
  next() {
    if (!this.key || !this.lookedAt) return null;
    const snap = this.snapshot();
    const fp = fingerprint([this.key.kid, snap]);
    if (this.state.kid === this.key.kid && this.state.fp === fp) return null;
    const first = this.state.kid !== this.key.kid;
    const pubFp = fingerprint(snap.public);
    const out = { sealed: seal(this.key.pub, snap), public_changed: !first && this.state.public_fp !== pubFp, first };
    Object.defineProperty(out, "pending", { value: { kid: this.key.kid, fp, public_fp: pubFp } }); // not sent
    return out;
  }

  /** The main server stored it: remember it (survives restarts). */
  sent(rec) {
    this.state = rec.pending;
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state), { mode: 0o600 });
    } catch (e) {
      this.log(`IP watch: can't write ${this.stateFile}: ${e.message}`);
    }
    if (rec.public_changed) this.log("IP watch: public IP changed (sent encrypted)");
  }
}
