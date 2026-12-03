import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IpWatcher, isPublic, lanAddresses, parseIp } from "../src/ipwatch.js";

// the main server's side, to check what we send: a key pair and opening a record
function mainKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { pub: raw.toString("base64"), kid: crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16), raw, privateKey };
}
function openRec(k, b) {
  const epk = Buffer.from(b.epk, "base64");
  const shared = crypto.diffieHellman({ privateKey: k.privateKey, publicKey: crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: epk.toString("base64url") }, format: "jwk" }) });
  const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([epk, k.raw]), "watchdog-ipwatch-v1", 32));
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(b.iv, "base64"));
  d.setAAD(Buffer.from(`watchdog-ipwatch-v1|${b.kid}`));
  d.setAuthTag(Buffer.from(b.tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(b.ct, "base64")), d.final()]).toString());
}

const nic = (address, family = "IPv4", internal = false) => ({ address, family, internal });

test("addresses: public vs private, real interfaces only", () => {
  assert.deepEqual(parseIp("::ffff:203.0.113.5"), { family: 4, ip: "203.0.113.5" });
  assert.equal(parseIp("nope"), null);
  for (const ip of ["10.1.2.3", "192.168.1.1", "172.20.0.1", "100.100.1.1", "127.0.0.1", "fd00::1", "fe80::1", "::1"]) assert.equal(isPublic(parseIp(ip)), false, ip);
  for (const ip of ["203.0.113.5", "8.8.8.8", "2001:db8::1"]) assert.equal(isPublic(parseIp(ip)), true, ip);
  const lan = lanAddresses({
    lo: [nic("127.0.0.1", "IPv4", true)], vmbr0: [nic("192.168.1.20"), nic("fe80::1", "IPv6")], eth1: [nic("10.0.0.5", 4)],
    docker0: [nic("172.17.0.1")], veth12ab: [nic("169.254.1.1")], tap100i0: [nic("10.9.9.9")], wg0: [nic("10.8.0.2")],
  });
  assert.deepEqual(lan, [{ iface: "eth1", addr: "10.0.0.5" }, { iface: "vmbr0", addr: "192.168.1.20" }, { iface: "wg0", addr: "10.8.0.2" }]);
});

test("sends encrypted records only when something changed; remembers across restarts; quiet first record", async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ipw-")), "state.json");
  const asked = [];
  let v6 = "2001:db8::5";
  const fakeFetch = async (url) => {
    asked.push(url);
    if (url.includes("v6")) return { ok: true, text: async () => v6 + "\n" };
    return { ok: true, text: async () => "198.51.100.200" };
  };
  let ifaces = { eth0: [nic("192.168.1.20")] };
  const make = () => new IpWatcher({ stateFile, lookupUrls: { 4: "https://v4.test", 6: "https://v6.test" }, fetch: fakeFetch, interfaces: () => ifaces });
  const k = mainKey();
  const answer = (seen, key = k) => ({ pub: key.pub, kid: key.kid, seen });

  let w = make();
  assert.equal(w.next(), null); // no key from the main server: nothing
  w.onAnswer(answer("203.0.113.7"));
  assert.equal(w.next(), null); // waits for the lookup of the other protocol
  await w.lookup;
  assert.deepEqual(asked, ["https://v6.test"]); // IPv4 came from the main server
  let r = w.next();
  assert.equal(r.first, true);
  assert.equal(r.public_changed, false);
  assert.ok(!JSON.stringify(r).includes("203.0.113.7")); // encrypted
  assert.deepEqual(openRec(k, r.sealed), { public: { v4: "203.0.113.7", v6: "2001:db8::5" }, lan: [{ iface: "eth0", addr: "192.168.1.20" }] });
  w.sent(r);
  assert.equal(w.next(), null);
  assert.equal((fs.statSync(stateFile).mode & 0o777).toString(8), "600");

  // restart: same addresses → nothing sent again
  w = make();
  w.onAnswer(answer("203.0.113.7"));
  await w.lookup;
  assert.equal(w.next(), null);

  // LAN change: recorded, not a public change
  ifaces = { eth0: [nic("192.168.1.21")] };
  r = w.next();
  assert.equal(r.public_changed, false);
  w.sent(r);
  // public change seen by the main server
  w.onAnswer(answer("203.0.113.8"));
  r = w.next();
  assert.equal(r.public_changed, true);
  assert.equal(openRec(k, r.sealed).public.v4, "203.0.113.8");
  // not sent (main server unreachable): offered again next time
  assert.equal(w.next().public_changed, true);
  w.sent(w.next());

  // the main server is on our LAN: its view is private, so both come from the lookup
  asked.length = 0;
  w = make();
  w.onAnswer(answer("192.168.1.1"));
  await w.lookup;
  assert.deepEqual(asked.sort(), ["https://v4.test", "https://v6.test"]);
  assert.equal(openRec(k, w.next().sealed).public.v4, "198.51.100.200");

  // a lookup failure keeps the last answer (no false "changed")
  w = make();
  w.onAnswer(answer("203.0.113.8"));
  await w.lookup;
  assert.equal(w.next(), null);
  v6 = "garbage";
  w.lookedAt = 0;
  w.refresh();
  await w.lookup;
  assert.equal(w.next(), null);

  // a new key on the main server (reset): the current addresses again, as a first record
  const k2 = mainKey();
  w.onAnswer(answer("203.0.113.8", k2));
  r = w.next();
  assert.equal(r.first, true);
  assert.equal(openRec(k2, r.sealed).public.v4, "203.0.113.8");
  // key removed on the main server: nothing collected
  w.onAnswer(undefined);
  assert.equal(w.next(), null);
});
