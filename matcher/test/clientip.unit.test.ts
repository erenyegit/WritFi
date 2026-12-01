/**
 * The client address behind the per-IP relay limits: X-Forwarded-For only
 * from a trusted proxy and only its rightmost hop (the one that proxy
 * appended), the socket peer otherwise; ports, brackets and IPv4-mapped forms
 * stripped; IPv6 clients bucketed by /64.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { clientIp, trustedProxyList } from "../src/api.ts";
import { PRIVATE_RANGES } from "../src/config.ts";

const privateProxies = trustedProxyList(PRIVATE_RANGES);

test("R32a behind a trusted proxy: the hop it appended, never what the client wrote before it", () => {
  assert.equal(clientIp("203.0.113.9", "172.18.0.3", privateProxies), "203.0.113.9");
  assert.equal(clientIp("1.1.1.1, 2.2.2.2, 203.0.113.9", "10.0.1.5", privateProxies), "203.0.113.9");
  assert.equal(clientIp(["1.1.1.1", "203.0.113.9"], "192.168.1.2", privateProxies), "203.0.113.9");
  assert.equal(clientIp("203.0.113.9", "::ffff:127.0.0.1", privateProxies), "203.0.113.9");
  assert.equal(clientIp("203.0.113.9:51234", "10.0.0.2", privateProxies), "203.0.113.9", "a port is stripped");
  // A hop that is not an address: the proxy itself is the best bucket there is.
  assert.equal(clientIp("unknown", "10.0.0.2", privateProxies), "10.0.0.2");
  assert.equal(clientIp("", "10.0.0.2", privateProxies), "10.0.0.2");
  assert.equal(clientIp(undefined, undefined, privateProxies), null);
});

test("R32b from a peer that is not a trusted proxy, its own address whatever the header says", () => {
  assert.equal(clientIp("1.1.1.1", "198.51.100.7", privateProxies), "198.51.100.7");
  assert.equal(clientIp(undefined, "::ffff:198.51.100.7", privateProxies), "198.51.100.7");
  // RELAY_TRUSTED_PROXIES=none: the header is never used.
  assert.equal(clientIp("203.0.113.9", "10.0.0.2", trustedProxyList([])), "10.0.0.2");
  // A configured proxy address only.
  const one = trustedProxyList(["198.51.100.250/32"]);
  assert.equal(clientIp("203.0.113.9", "198.51.100.250", one), "203.0.113.9");
  assert.equal(clientIp("203.0.113.9", "10.0.0.2", one), "10.0.0.2");
});

test("R32c IPv6 clients count per /64", () => {
  for (const a of ["2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0db8:0001:0002:0:0:0:9", "2001:DB8:1:2::abcd", "[2001:db8:1:2::5]:443"])
    assert.equal(clientIp(a, "10.0.0.2", privateProxies), "2001:db8:1:2::/64", a);
  assert.equal(clientIp("2001:db8:1:3::1", "10.0.0.2", privateProxies), "2001:db8:1:3::/64");
  assert.equal(clientIp("2001:db8::1", "10.0.0.2", privateProxies), "2001:db8:0:0::/64");
  assert.equal(clientIp(undefined, "2001:db8:1:2::77", privateProxies), "2001:db8:1:2::/64", "a direct IPv6 peer");
  assert.equal(clientIp(undefined, "fe80::1%eth0", privateProxies), "fe80:0:0:0::/64", "a zone is stripped");
  // An IPv6 proxy peer in the private ranges is trusted too.
  assert.equal(clientIp("203.0.113.9", "fd00::5", privateProxies), "203.0.113.9");
});
