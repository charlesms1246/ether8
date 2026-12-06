import assert from "node:assert/strict";
import { test } from "node:test";
import { type Lookup, embeddedIpv4, isLive, isPublicAddress } from "../src/http.ts";

const resolvesTo = (...addresses: string[]): Lookup => async () => addresses;

function stubFetch(status: number) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status });
  }) as typeof fetch;
  return { get, calls };
}

test("public and non-public addresses", () => {
  for (const ip of ["8.8.8.8", "104.16.0.1", "2606:4700::1111"]) assert.ok(isPublicAddress(ip), ip);
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not-an-ip",
  ]) assert.ok(!isPublicAddress(ip), ip);
});

test("multicast, reserved, documentation, benchmarking and IPv6 transition ranges are refused", () => {
  for (const ip of [
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255", "192.0.0.8", "192.0.2.1", "198.51.100.7",
    "203.0.113.9", "198.18.0.1", "198.19.255.255", "ff02::1", "fec0::1", "64:ff9b::808:808", "2002:808:808::1",
    "2001:0:4136:e378:8000:63bf:f7f7:f7f7", "::ffff:7f00:1",
  ]) assert.ok(!isPublicAddress(ip), ip);
  assert.ok(!isPublicAddress("100::1"), "100::/64 discard");
  assert.ok(!isPublicAddress("2001:db8::1"), "2001:db8::/32 documentation");
  for (const ip of ["198.20.0.1", "223.255.255.1", "2001:db9::1", "2003::1"]) assert.ok(isPublicAddress(ip), ip);
  assert.ok(isPublicAddress("100:0:0:1::1"), "just outside 100::/64");
});

test("the IPv4 inside v4-mapped, NAT64, 6to4 and Teredo addresses is decoded", () => {
  assert.equal(embeddedIpv4("::ffff:7f00:1"), "127.0.0.1");
  assert.equal(embeddedIpv4("::ffff:10.0.0.1"), "10.0.0.1");
  assert.equal(embeddedIpv4("64:ff9b::a9fe:a9fe"), "169.254.169.254");
  assert.equal(embeddedIpv4("2002:c0a8:101::1"), "192.168.1.1");
  // Teredo stores the client address inverted.
  assert.equal(embeddedIpv4("2001:0:4136:e378:8000:63bf:80ff:fffe"), "127.0.0.1");
  assert.equal(embeddedIpv4("2606:4700::1111"), null);
});

test("402 and 2xx are live; redirects and errors are not", async () => {
  for (const [status, live] of [[402, true], [200, true], [204, true], [302, false], [301, false], [404, false], [500, false]] as const) {
    const { get, calls } = stubFetch(status);
    assert.equal(await isLive("https://api.example.com/x", resolvesTo("93.184.216.34"), get), live, String(status));
    assert.equal(calls[0].init?.redirect, "manual");
  }
});

test("refuses http, private resolutions and private literals without fetching", async () => {
  const cases: [string, Lookup][] = [
    ["http://api.example.com/x", resolvesTo("93.184.216.34")],
    ["https://internal.example.com/x", resolvesTo("10.0.0.5")],
    ["https://mixed.example.com/x", resolvesTo("93.184.216.34", "127.0.0.1")],
    ["https://metadata.example.com/x", resolvesTo("169.254.169.254")],
    ["https://v6.example.com/x", resolvesTo("fe80::1")],
    ["https://empty.example.com/x", resolvesTo()],
    ["https://127.0.0.1/x", resolvesTo("93.184.216.34")],
    ["https://[::1]/x", resolvesTo("93.184.216.34")],
    ["not a url", resolvesTo("93.184.216.34")],
  ];
  for (const [url, lookup] of cases) {
    const { get, calls } = stubFetch(402);
    assert.equal(await isLive(url, lookup, get), false, url);
    assert.equal(calls.length, 0, url);
  }
});

test("a failing lookup is not live", async () => {
  const { get } = stubFetch(402);
  const failing: Lookup = async () => {
    throw new Error("ENOTFOUND");
  };
  assert.equal(await isLive("https://gone.example.com/x", failing, get), false);
});
