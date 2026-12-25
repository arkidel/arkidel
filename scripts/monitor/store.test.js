// Verified-TLS contract for the monitor's database connection (JDC ruling
// 2026-12-25). Fully offline: these tests build configuration and construct
// (never connect) a pg Client to read the TLS setting pg would really use.
// The host is a reserved .invalid name and the password is a dummy.

import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { buildMonitorDbConfig, createPgStore, describeDbError } from "./store.mjs";
import { SUPABASE_CA_PEM, SUPABASE_CA_SHA256 } from "./supabase-ca.mjs";

const BASE = "postgres://bot.ref:dummy%40pw@pooler.invalid:5432/postgres";
const VERIFIED = { ca: SUPABASE_CA_PEM, rejectUnauthorized: true };

// What pg resolves after merging the URL with the ssl option.
const effective = (config) => new pg.Client(config).connectionParameters;

describe("buildMonitorDbConfig", () => {
  it.each([
    "",
    "?sslmode=no-verify",
    "?sslmode=disable",
    "?sslmode=prefer",
    "?sslmode=require",
    "?sslmode=verify-ca",
    "?sslmode=verify-full",
    "?ssl=0",
    "?ssl=false",
    "?ssl=no-verify",
    "?uselibpqcompat=true&sslmode=require",
    "?sslrootcert=/nonexistent.crt&sslcert=/nonexistent&sslkey=/nonexistent",
    "?sslmode=verify-full&sslmode=no-verify",
    "?SSLMODE=no-verify",
  ])("verifies against the committed CA with URL params %j", (query) => {
    expect(effective(buildMonitorDbConfig(BASE + query)).ssl).toEqual(VERIFIED);
  });

  it("documents why stripping is needed: pg lets the URL override the ssl option", () => {
    const unstripped = { connectionString: `${BASE}?sslmode=no-verify`, ssl: VERIFIED };
    expect(effective(unstripped).ssl).toEqual({ rejectUnauthorized: false });
  });

  it("keeps the credentials, host, database and non-SSL params intact", () => {
    const params = effective(
      buildMonitorDbConfig(`${BASE}?application_name=monitor&sslmode=no-verify`),
    );
    expect(params).toMatchObject({
      user: "bot.ref",
      host: "pooler.invalid",
      port: 5432,
      database: "postgres",
      application_name: "monitor",
    });
    expect(params.password).toBe("dummy@pw");
  });

  it.each([["empty", ""], ["null", null], ["garbage", "not a certificate"]])(
    "refuses a missing or unreadable CA (%s)",
    (_label, ca) => {
      expect(() => buildMonitorDbConfig(BASE, { ca })).toThrow(/missing or unreadable.*Refusing to connect/);
    },
  );

  it("refuses a valid certificate that is not the pinned Supabase CA", () => {
    expect(() => buildMonitorDbConfig(BASE, { ca: rootCertificates[0] })).toThrow(
      /does not match the pinned.*Refusing to connect/,
    );
  });

  it.each(["postgres://bot:hunter2@bad host:5432/db", "https://bot:hunter2@pooler.invalid/db"])(
    "rejects an invalid URL without leaking the connection string",
    async (bad) => {
      const err = await createPgStore(bad).catch((e) => e);
      expect(err.message).toBe("MONITOR_DB_URL is not a valid Postgres URL.");
      expect(err.input).toBeUndefined();
      expect(err.cause).toBeUndefined();
    },
  );
});

describe("committed CA", () => {
  it("is the self-signed Supabase root matching the pinned fingerprint", () => {
    const cert = new X509Certificate(SUPABASE_CA_PEM);
    expect(cert.fingerprint256).toBe(SUPABASE_CA_SHA256);
    expect(cert.subject).toContain("CN=Supabase Root 2021 CA");
    expect(cert.ca).toBe(true);
    expect(cert.checkIssued(cert)).toBe(true);
  });
});

describe("describeDbError", () => {
  it.each([
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
  ])("names %s as a TLS verification failure", (code) => {
    const cause = Object.assign(new Error("boom"), { code });
    const err = describeDbError(cause);
    expect(err.message).toContain(`TLS verification failed (${code})`);
    expect(err.cause).toBe(cause);
  });

  it("names a server that offers no TLS", () => {
    const err = describeDbError(new Error("The server does not support SSL connections"));
    expect(err.message).toContain("TLS verification failed");
  });

  it("passes unrelated errors through untouched", () => {
    const err = Object.assign(new Error("password authentication failed"), { code: "28P01" });
    expect(describeDbError(err)).toBe(err);
  });
});
