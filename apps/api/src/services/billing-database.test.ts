import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { BillingDocument } from "@aires/shared";

const db = new PGlite();
const migrations = new URL("../../../../supabase/migrations/", import.meta.url);
const org = "00000000-0000-4000-8000-000000000001";
const outsiderOrg = "00000000-0000-4000-8000-000000000002";
const actor = "00000000-0000-4000-8000-000000000011";
const outsider = "00000000-0000-4000-8000-000000000012";
const request = "00000000-0000-4000-8000-000000000021";
const timestamp = "2026-12-05T12:00:00.000Z";
const pdf = Buffer.from("%PDF- fixture").toString("base64");
const details = { totalCents: 770000 };

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
  for (const file of (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(file, migrations), "utf8");
    // gen_random_uuid() is built in on the PostgreSQL version bundled with PGlite.
    await db.exec(sql.replace(/create extension if not exists pgcrypto;/, ""));
  }
  await db.query("insert into auth.users values ($1),($2)", [actor, outsider]);
  await db.query("insert into aires.organizations(id,name) values ($1,'Aires'),($2,'Outra')", [
    org,
    outsiderOrg,
  ]);
  await db.query(
    "insert into aires.organization_members(organization_id,user_id,role) values ($1,$2,'owner'),($3,$4,'owner')",
    [org, actor, outsiderOrg, outsider],
  );
}, 30_000);

afterAll(async () => db.close());

async function change(
  action: string,
  options: {
    org?: string;
    actor?: string;
    id?: string;
    version?: number;
    details?: object;
    number?: number;
    pdf?: string;
    request?: string;
  } = {},
) {
  const { rows } = await db.query<{ result: BillingDocument }>(
    "select aires.change_billing_document($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
    [
      options.org ?? org,
      options.actor ?? actor,
      action,
      options.id ?? null,
      options.version ?? null,
      options.details ?? null,
      options.number ?? null,
      options.pdf ?? null,
      options.number ? timestamp : null,
      options.request ?? null,
    ],
  );
  return rows[0]!.result;
}

it("persiste, protege, emite e corrige em transações sem criar lançamentos", async () => {
  await db.query(
    "insert into aires.billing_commands(organization_id,user_id,request_id,fingerprint) values ($1,$2,$3,'fixture')",
    [org, actor, request],
  );
  const draft = await change("create", { details, request });
  expect((await change("create", { details, request })).id).toBe(draft.id);
  const read = () =>
    db.query("select status, version, details from aires.billing_documents where id=$1", [
      draft.id,
    ]);
  expect((await read()).rows[0]).toMatchObject({ status: "draft", version: 1, details });
  await expect(change("cancel", { id: draft.id, version: 1, actor: outsider })).rejects.toThrow(
    "billing_forbidden",
  );
  await expect(
    change("cancel", { id: draft.id, version: 1, org: outsiderOrg, actor: outsider }),
  ).rejects.toThrow("billing_not_found");
  const edited = await change("edit", {
    id: draft.id,
    version: 1,
    details: { totalCents: 800000 },
  });
  const approved = { id: draft.id, version: 2, details: edited.details, number: 1, pdf };
  await expect(change("issue", { ...approved, version: 1 })).rejects.toThrow("billing_conflict");
  await expect(change("issue", { ...approved, pdf: "%%%INVALID" })).rejects.toThrow();
  expect((await read()).rows[0]).toMatchObject({ status: "draft", version: 2 });
  const results = await Promise.all([change("issue", approved), change("issue", approved)]);
  expect(results.map((result) => [result.id, result.number])).toEqual([
    [draft.id, 1],
    [draft.id, 1],
  ]);
  const correction = await change("correct", { id: draft.id, version: 2 });
  expect(correction.previous_id).toBe(draft.id);
  const replacement = await change("issue", {
    id: correction.id,
    version: 1,
    number: 2,
    pdf,
    details: correction.details,
  });
  expect((await read()).rows[0]).toMatchObject({ status: "replaced" });
  expect((await change("cancel", { id: replacement.id, version: 1 })).status).toBe("cancelled");
  expect((await db.query("select count(*)::int n from aires.billing_files")).rows[0]).toEqual({
    n: 2,
  });
  expect(
    (await db.query("select count(*)::int n from aires.audit_logs where action like 'billing.%'"))
      .rows[0],
  ).toEqual({ n: 7 });
  for (const table of ["ledger_entries", "receipts", "expenses", "worker_advances"]) {
    expect((await db.query(`select count(*)::int n from aires.${table}`)).rows[0]).toEqual({
      n: 0,
    });
  }
  await db.exec("set role authenticated");
  await expect(db.query("select * from aires.billing_files")).rejects.toThrow("permission denied");
  await expect(change("create", { details })).rejects.toThrow("permission denied");
  await db.exec("reset role");
}, 20_000);
