-- Change monitoring, stage 2 (JDC rulings 2026-08-30). Model triage is in,
-- advisory-only; acknowledgment is always human. This migration:
--   1. adds the normalized-content columns to monitor_source_state (the text
--      exactly as hashed; current moves to previous only when the hash
--      changes) so the review surface can render a real diff;
--   2. opens a READ path on monitor_source_state to authenticated org
--      members (amending the stage-1 total API lockout, which predates the
--      review surface) plus a single-purpose UPDATE path that can only reset
--      diff_status to 'unchanged' — the acknowledgment promotion, nothing
--      else (column-level grant + WITH CHECK);
--   3. creates monitor_acknowledgments — the append-only human audit record
--      that is the ONLY path that clears a sticky 'changed';
--   4. creates monitor_triage — append-only advisory model output, cached by
--      diff hash pair. Triage never writes acknowledgment or source state.
--
-- REQUIRES JDC SIGN-OFF BEFORE APPLY (sign-off: JDC rulings 2026-08-30).

-- ---- 1. Content columns ----------------------------------------------------

ALTER TABLE public.monitor_source_state
  ADD COLUMN current_content  text,
  ADD COLUMN previous_content text;

COMMENT ON COLUMN public.monitor_source_state.current_content IS
  'Normalized text exactly as hashed into content_hash (null for non-textual bodies, hashed as raw bytes). Written only by the monitor role.';
COMMENT ON COLUMN public.monitor_source_state.previous_content IS
  'The prior current_content, moved here only when the content hash changes — the left side of the review diff.';

-- ---- Membership helper -----------------------------------------------------
-- The monitor tables are not tenant data (registry ids are global), so the
-- policies gate on "is the caller a member of ANY organization" rather than
-- a per-row org. SECURITY DEFINER for the same reason as is_org_member: the
-- membership lookup must not depend on org_members' own RLS.

create function public.is_any_org_member()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.org_members
    where user_id = (select auth.uid())
  );
$$;

revoke all on function public.is_any_org_member() from public;
grant execute on function public.is_any_org_member() to authenticated;

-- ---- 2. Review-surface access to monitor_source_state ----------------------
-- SELECT: org members read everything (the /monitor table and diff).
-- UPDATE: column-level grant on diff_status alone, and the policy's WITH
-- CHECK pins the new value to 'unchanged' — so the app can perform exactly
-- the acknowledgment promotion and nothing else. Hashes, content, and fetch
-- state remain writable only by monitor_bot.

GRANT SELECT ON public.monitor_source_state TO authenticated;
GRANT UPDATE (diff_status) ON public.monitor_source_state TO authenticated;

CREATE POLICY monitor_state_select_member ON public.monitor_source_state
  FOR SELECT TO authenticated
  USING (public.is_any_org_member());

CREATE POLICY monitor_state_ack_reset ON public.monitor_source_state
  FOR UPDATE TO authenticated
  USING (public.is_any_org_member())
  WITH CHECK (public.is_any_org_member() AND diff_status = 'unchanged');

-- ---- 3. Acknowledgments (append-only human audit record) -------------------

CREATE TABLE public.monitor_acknowledgments (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  registry_id       text        NOT NULL,
  acknowledged_hash text        NOT NULL,
  disposition       text        NOT NULL
                    CHECK (disposition IN ('reverified', 'dismissed_cosmetic')),
  note              text,
  acknowledged_by   uuid        REFERENCES auth.users,
  acknowledged_at   timestamptz DEFAULT now()
);

COMMENT ON TABLE public.monitor_acknowledgments IS
  'Human acknowledgment of a monitored-source change — the only path that clears a sticky changed status. Append-only; reverified never touches data.js (verified-date changes remain JDC-signed amendments through the normal channel).';

CREATE INDEX monitor_acknowledgments_registry_idx
  ON public.monitor_acknowledgments (registry_id);

ALTER TABLE public.monitor_acknowledgments ENABLE ROW LEVEL SECURITY;
-- Revoke from BOTH API roles first (the schema's default privileges hand new
-- tables more than SELECT/INSERT — TRUNCATE included, which bypasses RLS),
-- then grant back exactly the append-only surface.
REVOKE ALL ON public.monitor_acknowledgments FROM anon, authenticated;
GRANT SELECT, INSERT ON public.monitor_acknowledgments TO authenticated;
-- No UPDATE/DELETE grants or policies: append-only audit record.

CREATE POLICY monitor_ack_select_member ON public.monitor_acknowledgments
  FOR SELECT TO authenticated
  USING (public.is_any_org_member());

CREATE POLICY monitor_ack_insert_member ON public.monitor_acknowledgments
  FOR INSERT TO authenticated
  WITH CHECK (public.is_any_org_member() AND acknowledged_by = (select auth.uid()));

-- ---- 4. Triage (append-only advisory model output) -------------------------

CREATE TABLE public.monitor_triage (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  registry_id    text        NOT NULL,
  diff_hash_pair text        NOT NULL,
  model          text        NOT NULL,
  prompt_version text        NOT NULL,
  output         jsonb       NOT NULL,
  created_at     timestamptz DEFAULT now()
);

COMMENT ON TABLE public.monitor_triage IS
  'Model-generated triage of a source diff — advisory only, cached by diff_hash_pair. Never clears a change; acknowledgment is always human. Append-only.';

CREATE INDEX monitor_triage_pair_idx
  ON public.monitor_triage (registry_id, diff_hash_pair);

ALTER TABLE public.monitor_triage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.monitor_triage FROM anon, authenticated;
GRANT SELECT, INSERT ON public.monitor_triage TO authenticated;
-- No UPDATE/DELETE grants or policies: append-only.

CREATE POLICY monitor_triage_select_member ON public.monitor_triage
  FOR SELECT TO authenticated
  USING (public.is_any_org_member());

CREATE POLICY monitor_triage_insert_member ON public.monitor_triage
  FOR INSERT TO authenticated
  WITH CHECK (public.is_any_org_member());
