// Source-monitoring review surface (stage 2, JDC rulings 2026-08-30).
//
// Auth-gated internal tool for org members: one table of every registry
// source (static truth from registry.json) joined to its fetch state
// (monitor_source_state, read through src/data/monitor.js). Plain tool
// styling — no decorative motifs — and counsel register throughout ("the
// source changed", "notice provisions may be affected"; engine vocabulary
// stays in code).
//
// 'changed' rows expand to three things:
//   - a unified diff of previous_content vs current_content (Ink on Bone;
//     Ember accents only on the changed-line markers) — deterministic,
//     computed client-side from the stored text (monitor-diff.js);
//   - the triage panel: on-demand, advisory-only model triage, cached by
//     diff hash pair, never run automatically, and never able to clear the
//     change;
//   - the acknowledgment form — the ONLY path that clears a sticky change,
//     and it is always human (an explicitly chosen disposition + a required
//     note, recorded append-only — stage-2.1 guardrails, JDC 2026-09-13).
// Rows failing repeatedly (3+ consecutive failures) get a flat callout row;
// no diff, no acknowledgment.

import { useEffect, useMemo, useState } from "react";
import registry from "../../registry.json";
import {
  listMonitorSourceState,
  acknowledge,
  getTriageForPair,
  requestTriage,
} from "../data/monitor.js";
import { useAuth } from "../auth/AuthProvider.jsx";
import usePageTitle from "../usePageTitle.js";
import { useTopBarHeader } from "../components/TopBarContext.jsx";
import { diffSegments, collapseContext } from "./monitor-diff.js";

const MIDNIGHT = "#1B2A3F";
const BONE = "#FAF8F2";
const PARCHMENT = "#E8DDC4";
const INK = "#2C2418";
const EMBER = "#C76E3A";
const MIST = "#9FAEC2";
const HAIRLINE = "1px solid rgba(27,42,63,0.18)";
const MONO_STACK = "'JetBrains Mono', ui-monospace, monospace";
const SANS_STACK = "'Inter', sans-serif";

const markStyle = {
  fontFamily: SANS_STACK,
  fontSize: 11,
  fontWeight: 500,
  letterSpacing: "0.18em",
  textTransform: "uppercase",
  color: MIDNIGHT,
  opacity: 0.7,
};

const cellStyle = {
  padding: "10px 12px",
  fontFamily: SANS_STACK,
  fontSize: 13,
  color: INK,
  verticalAlign: "top",
  borderTop: HAIRLINE,
  textAlign: "left",
};

// Counsel-register status labels — never engine vocabulary on this surface.
const STATUS_LABELS = {
  pending: "Awaiting first fetch",
  unchanged: "No change",
  changed: "The source changed",
  fetch_error: "Fetch failed",
  manual: "Manual review",
};

const CLASSIFICATION_LABELS = {
  substantive: "Substantive",
  cosmetic: "Cosmetic",
  uncertain: "Uncertain",
};

const SEVERITY_LABELS = {
  review_now: "Review now",
  routine_review: "Routine review",
};

// Verbatim per the JDC ruling — rendered persistently on the triage panel.
export const TRIAGE_ADVISORY_LABEL =
  "Model-generated triage — advisory only. Deterministic outputs are never model-generated; this characterization does not clear the change.";

const DISPOSITION_OPTIONS = [
  {
    value: "reverified",
    label: "The source was re-verified against the modeled provisions.",
  },
  {
    value: "dismissed_cosmetic",
    label: "The change is cosmetic; the notice provisions are not affected.",
  },
];

const fmtStamp = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const date = d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${date} · ${time}`;
};

const diffHashPairOf = (state) =>
  state?.previous_hash && state?.content_hash ? `${state.previous_hash}:${state.content_hash}` : null;

// Compact provenance label — host + path, no scheme, no "www." (stage 2.1,
// JDC 2026-09-13): rows sharing a citation (e.g. the three NY § 899-aa
// sources) were indistinguishable in the table.
export function sourceHostPath(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    const path = u.pathname.replace(/\/$/, "");
    return `${host}${path}${u.search || ""}`;
  } catch {
    return String(url || "");
  }
}

function Dash() {
  return <span style={{ color: MIST }}>—</span>;
}

// ---- Diff ------------------------------------------------------------------

function DiffView({ previous, current }) {
  const rows = useMemo(
    () => collapseContext(diffSegments(previous, current), 2),
    [previous, current]
  );
  if (previous == null || current == null) {
    return (
      <p style={{ fontFamily: SANS_STACK, fontSize: 13, color: INK, margin: 0 }}>
        The stored record for this change predates content capture, so no text
        comparison is available. The source itself remains the reference.
      </p>
    );
  }
  return (
    <div
      data-testid="monitor-diff"
      style={{
        background: BONE,
        border: HAIRLINE,
        borderRadius: 8,
        padding: "10px 12px",
        maxHeight: 360,
        overflowY: "auto",
      }}
    >
      {rows.map((row, idx) => {
        if (row.type === "ellipsis") {
          return (
            <div key={idx} style={{ fontFamily: MONO_STACK, fontSize: 12, color: MIST, padding: "2px 0" }}>
              ···
            </div>
          );
        }
        const marker = row.type === "removed" ? "−" : row.type === "added" ? "+" : " ";
        return (
          <div key={idx} style={{ display: "flex", gap: 8, padding: "1px 0" }}>
            <span
              style={{
                fontFamily: MONO_STACK,
                fontSize: 12,
                width: 12,
                flex: "0 0 12px",
                // Ember accents only on the changed-line markers; the text
                // itself stays Ink on Bone.
                color: row.type === "context" ? MIST : EMBER,
                fontWeight: row.type === "context" ? 400 : 700,
              }}
            >
              {marker}
            </span>
            <span
              style={{
                fontFamily: SANS_STACK,
                fontSize: 12.5,
                lineHeight: 1.5,
                color: row.type === "context" ? "rgba(44,36,24,0.62)" : INK,
              }}
            >
              {row.text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ---- Triage panel ----------------------------------------------------------

function TriagePanel({ registryId, diffHashPair }) {
  const [triage, setTriage] = useState(null);
  const [running, setRunning] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(null);

  // Cached-by-hash-pair: an existing triage of exactly this diff renders
  // without a model call; the endpoint applies the same cache server-side.
  useEffect(() => {
    let active = true;
    setTriage(null);
    setLoaded(false);
    setError(null);
    if (!diffHashPair) {
      setLoaded(true);
      return undefined;
    }
    getTriageForPair(registryId, diffHashPair)
      .then((row) => {
        if (!active) return;
        setTriage(row);
        setLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [registryId, diffHashPair]);

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      const result = await requestTriage(registryId);
      setTriage(result);
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setRunning(false);
    }
  };

  const output = triage?.output;
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ ...markStyle, marginBottom: 6 }}>Triage</div>
      {!output && loaded && (
        <button
          type="button"
          onClick={run}
          disabled={running}
          style={{
            fontFamily: SANS_STACK,
            fontSize: 13,
            fontWeight: 500,
            color: MIDNIGHT,
            background: "#fff",
            border: HAIRLINE,
            borderRadius: 8,
            padding: "7px 14px",
            cursor: running ? "default" : "pointer",
            opacity: running ? 0.6 : 1,
          }}
        >
          {running ? "Running triage…" : "Run triage"}
        </button>
      )}
      {error && (
        <p style={{ fontFamily: SANS_STACK, fontSize: 12.5, color: EMBER, margin: "8px 0 0" }}>{error}</p>
      )}
      {output && (
        <div
          data-testid="triage-output"
          style={{ background: "#fff", border: HAIRLINE, borderRadius: 8, padding: "10px 12px" }}
        >
          <p style={{ fontFamily: SANS_STACK, fontSize: 13, color: INK, margin: 0 }}>
            <strong>{CLASSIFICATION_LABELS[output.classification] || "Uncertain"}</strong>
            {" · "}
            {SEVERITY_LABELS[output.severity_suggestion] || "Review now"}
          </p>
          {output.affected_provisions?.length > 0 && (
            <p style={{ fontFamily: MONO_STACK, fontSize: 12, color: INK, margin: "6px 0 0" }}>
              {output.affected_provisions.join(" · ")}
            </p>
          )}
          <p style={{ fontFamily: SANS_STACK, fontSize: 13, lineHeight: 1.5, color: INK, margin: "6px 0 0" }}>
            {output.summary}
          </p>
        </div>
      )}
      <p
        style={{
          fontFamily: SANS_STACK,
          fontSize: 11.5,
          lineHeight: 1.5,
          color: "rgba(44,36,24,0.62)",
          margin: "8px 0 0",
        }}
      >
        {TRIAGE_ADVISORY_LABEL}
      </p>
    </div>
  );
}

// ---- Acknowledgment form ---------------------------------------------------

// Guardrails (stage 2.1, JDC 2026-09-13, after the first live ack round
// produced 7 bare 'reverified' entries in seconds): no disposition is ever
// pre-selected, and the note is REQUIRED, non-empty — an acknowledgment
// clears a sticky change, so it must record an explicit choice and its
// basis, never a reflex click.
function AckForm({ registryId, acknowledgedHash, onAcknowledged }) {
  const auth = useAuth();
  const [disposition, setDisposition] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const incomplete = !disposition || !note.trim();

  const submit = async () => {
    if (incomplete || saving) return;
    setSaving(true);
    setError(null);
    try {
      const { promoted } = await acknowledge({
        registryId,
        acknowledgedHash,
        disposition,
        note: note.trim(),
        userId: auth?.user?.id,
      });
      onAcknowledged(promoted);
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ ...markStyle, marginBottom: 6 }}>Acknowledgment</div>
      <div role="radiogroup" aria-label="Disposition">
        {DISPOSITION_OPTIONS.map((opt) => (
          <label
            key={opt.value}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              fontFamily: SANS_STACK,
              fontSize: 13,
              color: INK,
              padding: "4px 0",
              cursor: "pointer",
            }}
          >
            <input
              type="radio"
              name={`disposition-${registryId}`}
              value={opt.value}
              checked={disposition === opt.value}
              onChange={() => setDisposition(opt.value)}
              style={{ marginTop: 2 }}
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>
      <textarea
        aria-label="Acknowledgment note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Required — the basis for this disposition; where a signed amendment landed, if applicable."
        rows={2}
        style={{
          width: "100%",
          boxSizing: "border-box",
          marginTop: 8,
          fontFamily: SANS_STACK,
          fontSize: 13,
          color: INK,
          background: "#fff",
          border: HAIRLINE,
          borderRadius: 8,
          padding: "8px 10px",
          resize: "vertical",
        }}
      />
      {error && (
        <p style={{ fontFamily: SANS_STACK, fontSize: 12.5, color: EMBER, margin: "8px 0 0" }}>{error}</p>
      )}
      <button
        type="button"
        onClick={submit}
        disabled={incomplete || saving}
        style={{
          marginTop: 10,
          fontFamily: SANS_STACK,
          fontSize: 13,
          fontWeight: 500,
          color: "#fff",
          background: MIDNIGHT,
          border: "none",
          borderRadius: 8,
          padding: "8px 16px",
          cursor: incomplete || saving ? "default" : "pointer",
          opacity: incomplete || saving ? 0.55 : 1,
        }}
      >
        {saving ? "Recording…" : "Record acknowledgment"}
      </button>
    </div>
  );
}

// ---- Page ------------------------------------------------------------------

export default function Monitor() {
  usePageTitle("Source Monitoring");
  useTopBarHeader({ title: "Source Monitoring" });

  const [states, setStates] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [ackMessage, setAckMessage] = useState(null);

  const load = () =>
    listMonitorSourceState()
      .then((rows) => {
        setStates(rows);
        setLoadError(null);
      })
      .catch((err) => setLoadError(String(err?.message || err)));

  useEffect(() => {
    load();
  }, []);

  const stateById = useMemo(
    () => new Map((states || []).map((s) => [s.registry_id, s])),
    [states]
  );

  const rows = useMemo(
    () => registry.sources.map((source) => ({ source, state: stateById.get(source.id) || null })),
    [stateById]
  );

  const onAcknowledged = (registryId) => (promoted) => {
    setExpandedId(null);
    setAckMessage(
      promoted
        ? "The acknowledgment was recorded and the change is cleared."
        : "The acknowledgment was recorded, but a newer change has since been detected for this source — it remains open for review."
    );
    load();
  };

  return (
    <div style={{ maxWidth: 1080, margin: "0 auto", padding: "28px 24px 64px" }}>
      <div style={{ ...markStyle, marginBottom: 6 }}>Change Monitoring</div>
      <h1
        style={{
          fontFamily: "'Merriweather', serif",
          fontWeight: 400,
          fontSize: 26,
          color: MIDNIGHT,
          margin: "0 0 6px",
        }}
      >
        Monitored Sources
      </h1>
      <p style={{ fontFamily: SANS_STACK, fontSize: 13.5, lineHeight: 1.6, color: INK, margin: "0 0 20px", maxWidth: 720 }}>
        Every primary source behind the modeled rules, checked nightly. When a
        source changed, review the comparison below it and record an
        acknowledgment; until a person does, the change stays open.
      </p>

      {ackMessage && (
        <p
          style={{
            fontFamily: SANS_STACK,
            fontSize: 13,
            color: INK,
            background: "#fff",
            border: `1px solid ${PARCHMENT}`,
            borderRadius: 8,
            padding: "10px 14px",
            margin: "0 0 16px",
          }}
        >
          {ackMessage}
        </p>
      )}

      {loadError && (
        <p style={{ fontFamily: SANS_STACK, fontSize: 13, color: EMBER }}>
          The monitoring record could not be loaded: {loadError}
        </p>
      )}
      {!states && !loadError && (
        <p style={{ fontFamily: SANS_STACK, fontSize: 13, color: MIST }}>Loading…</p>
      )}

      {states && (
        <div style={{ background: "#fff", border: `1px solid ${PARCHMENT}`, borderRadius: 12, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {["Source", "Jurisdiction", "Status", "Last Fetched", "Last Changed", "Failures"].map((h) => (
                  <th key={h} style={{ ...cellStyle, ...markStyle, borderTop: "none", padding: "12px" }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ source, state }) => {
                const status = state?.diff_status || "pending";
                const changed = status === "changed";
                const failing = (state?.consecutive_failures || 0) >= 3;
                const expanded = expandedId === source.id;
                const pair = diffHashPairOf(state);
                return (
                  <FragmentRow
                    key={source.id}
                    source={source}
                    state={state}
                    status={status}
                    changed={changed}
                    failing={failing}
                    expanded={expanded}
                    pair={pair}
                    onToggle={() => setExpandedId(expanded ? null : source.id)}
                    onAcknowledged={onAcknowledged(source.id)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function FragmentRow({ source, state, status, changed, failing, expanded, pair, onToggle, onAcknowledged }) {
  return (
    <>
      <tr>
        <td style={cellStyle}>
          <span style={{ fontFamily: MONO_STACK, fontSize: 12.5 }}>{source.citation}</span>
          <span
            style={{
              display: "block",
              fontFamily: MONO_STACK,
              fontSize: 10.5,
              color: "rgba(44,36,24,0.55)",
              marginTop: 2,
              wordBreak: "break-word",
            }}
          >
            {sourceHostPath(source.source_url)}
          </span>
        </td>
        <td style={cellStyle}>{source.jurisdiction.toUpperCase()}</td>
        <td style={cellStyle}>
          {changed ? (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              style={{
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                fontFamily: SANS_STACK,
                fontSize: 13,
                fontWeight: 600,
                color: MIDNIGHT,
                textDecoration: "underline",
                textUnderlineOffset: 3,
              }}
            >
              {STATUS_LABELS.changed} — {expanded ? "close review" : "review"}
            </button>
          ) : (
            <span style={{ color: status === "unchanged" || status === "manual" ? INK : status === "fetch_error" ? EMBER : MIST }}>
              {STATUS_LABELS[status] || status}
            </span>
          )}
        </td>
        <td style={cellStyle}>{fmtStamp(state?.last_fetched_at) || <Dash />}</td>
        <td style={cellStyle}>{fmtStamp(state?.changed_at) || <Dash />}</td>
        <td style={cellStyle}>
          {state?.consecutive_failures ? (
            <span style={{ color: failing ? EMBER : INK, fontWeight: failing ? 600 : 400 }}>
              {state.consecutive_failures}
            </span>
          ) : (
            <Dash />
          )}
        </td>
      </tr>
      {failing && (
        <tr>
          <td colSpan={6} style={{ ...cellStyle, borderTop: "none", paddingTop: 0 }}>
            <p
              data-testid="failing-callout"
              style={{
                fontFamily: SANS_STACK,
                fontSize: 12.5,
                lineHeight: 1.5,
                color: INK,
                background: BONE,
                border: HAIRLINE,
                borderRadius: 8,
                padding: "8px 12px",
                margin: 0,
              }}
            >
              This source has failed {state.consecutive_failures} consecutive
              fetches. The address may have moved; the source needs attention
              before monitoring can resume.
            </p>
          </td>
        </tr>
      )}
      {changed && expanded && (
        <tr>
          <td colSpan={6} style={{ ...cellStyle, borderTop: "none", paddingTop: 0 }}>
            <div style={{ padding: "4px 0 12px" }}>
              <p style={{ fontFamily: SANS_STACK, fontSize: 13, lineHeight: 1.5, color: INK, margin: "0 0 10px" }}>
                The source changed{state?.changed_at ? ` on ${fmtStamp(state.changed_at)}` : ""}. Notice
                provisions may be affected — compare the previous and current
                text below, then record an acknowledgment.{" "}
                <a
                  href={source.source_url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: MIDNIGHT }}
                >
                  Open the source
                </a>
                .
              </p>
              <DiffView previous={state?.previous_content} current={state?.current_content} />
              <TriagePanel registryId={source.id} diffHashPair={pair} />
              <AckForm
                registryId={source.id}
                acknowledgedHash={state?.content_hash}
                onAcknowledged={onAcknowledged}
              />
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
