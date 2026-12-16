import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// No database access: guard the deploy ordering and backlog policy in the SQL file.
const migration = readFileSync(new URL("../../../../supabase/migrations/20261130000000_telegram_entry_control.sql", import.meta.url), "utf8");
describe("Telegram entry-control migration", () => {
  it("expires all proposed buys without enqueueing historic message edits before functions are installed", () => {
    const cleanup = /UPDATE public\.tg_tickets SET status = 'expired', expiry_notified = true, decided_at = now\(\)\s+WHERE kind = 'buy' AND status = 'proposed';/.exec(migration);
    expect(cleanup).not.toBeNull();
    expect(cleanup!.index).toBeLessThan(migration.indexOf("CREATE FUNCTION"));
    expect(migration.indexOf("BEGIN;")).toBeLessThan(cleanup!.index);
    expect(migration.trim().endsWith("COMMIT;")).toBe(true);
  });
  it("stores the caller's buy claim token atomically with executing and grants only that signature", () => {
    expect(migration).toContain("tg_claim_buy(p_id text, p_claim_token uuid)");
    expect(migration).toContain("SET status = 'executing', decided_at = now(), result = jsonb_build_object('claimToken', p_claim_token) WHERE id = t.id");
    expect(migration.match(/public\.tg_claim_buy\(text,uuid\)/g)).toHaveLength(2);
    expect(migration).not.toContain("public.tg_claim_buy(text)");
  });
  it("claims sells with a durable reference and reconciliation timestamp while indefinite locks block duplicates", () => {
    expect(migration).toContain("tg_claim_sell(p_user uuid, p_payload jsonb, p_ref uuid)");
    expect(migration).toContain("jsonb_build_object('refId', p_ref, 'reconciliationPending', true),now()) RETURNING *");
    expect(migration).toContain("(status = 'executing' OR (status = 'executed' AND created_at > now() - interval '90 seconds'))");
    expect(migration.match(/public\.tg_claim_sell\(uuid,jsonb,uuid\)/g)).toHaveLength(2);
  });
  it("persists expiry edit attempts on tickets", () => {
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS expiry_edit_attempts integer NOT NULL DEFAULT 0");
  });
  it("final review backstops: dedupe table, phantom cards and stale claims (2026-11-30)", () => {
    expect(migration).toMatch(/CREATE TABLE public\.tg_updates \(\s+update_id bigint PRIMARY KEY/);
    expect(migration).toContain("REVOKE ALL ON public.tg_updates FROM anon, authenticated;");
    const expire = migration.slice(migration.indexOf("CREATE FUNCTION public.tg_expire_cards()"), migration.indexOf("CREATE FUNCTION public.tg_card_pace_open()"));
    expect(expire).toMatch(/status = 'proposed' AND sent_at IS NULL AND tg_message_id IS NULL\s+AND created_at <= now\(\) - interval '2 minutes'/);
    // Only new-code claims (with a token) that never saved a reference are released.
    expect(expire).toMatch(/status = 'executing' AND result \? 'claimToken' AND NOT \(result \? 'refId'\)\s+AND decided_at <= now\(\) - interval '5 minutes'/);
  });
});

const volumeCut = readFileSync(new URL("../../../../supabase/migrations/20261216000000_telegram_card_volume_cut.sql", import.meta.url), "utf8");
describe("Telegram card volume cut (2026-12-16)", () => {
  it("non-SPX cards: 30-minute pace and a 5-a-day cap in both the pre-check and the reservation", () => {
    expect(volumeCut).not.toContain("'10 minutes'");
    expect(volumeCut.match(/interval '30 minutes'/g)).toHaveLength(2);
    const pace = volumeCut.slice(volumeCut.indexOf("tg_card_pace_open()"), volumeCut.indexOf("tg_reserve_card("));
    expect(pace).toMatch(/\) < 5\s*\$\$/);
    expect(volumeCut).toMatch(/IF sym <> 'SPX' AND NOT bypass AND \(SELECT count\(DISTINCT[\s\S]+?\) >= 5 THEN RETURN; END IF;/);
    // The cap counts ET-day cards that were delivered or are mid-delivery, never failed ones.
    expect(volumeCut.match(/AND \(tg_message_id IS NOT NULL OR status IN \('proposed','executing'\)\)/g)).toHaveLength(2);
    expect(volumeCut.match(/date_trunc\('day', now\(\) AT TIME ZONE 'America\/New_York'\) AT TIME ZONE 'America\/New_York'/g)).toHaveLength(2);
  });
  it("replaces in place inside one transaction and keeps the SPX lane and dedupe rules", () => {
    expect(volumeCut.match(/CREATE OR REPLACE FUNCTION/g)).toHaveLength(2);
    expect(volumeCut).not.toMatch(/^CREATE FUNCTION/m);
    expect(volumeCut.indexOf("BEGIN;")).toBeLessThan(volumeCut.indexOf("CREATE OR REPLACE FUNCTION"));
    expect(volumeCut.trim().endsWith("COMMIT;")).toBe(true);
    expect(volumeCut).toContain("pg_advisory_xact_lock(hashtextextended('tg-card-dispatch',0))");
    expect(volumeCut).toContain("coalesce(decided_at,created_at) > now() - interval '20 minutes'");
  });
});
