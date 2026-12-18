"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { AppShell } from "@/components/app-shell";
import { Button, EmptyState, LoadingState, Panel, StatusBadge } from "@/components/ui";
import { translations, type Copy, type Locale } from "@/lib/i18n";
import { AIPlayground } from "@/components/ai-playground";
import { AITestCenter } from "@/components/ai-test-center";

type Organization = { id: string; name: string; is_demo: boolean };
type Lead = {
  id: string;
  full_name: string | null;
  phone: string | null;
  status: string;
  consent_status: string;
};
type Call = {
  id: string;
  call_sid: string | null;
  status: string;
  language: string;
  created_at: string;
};
type Feedback = {
  tone: "success" | "error" | "info";
  message: string;
  detail?: string;
};
type ActionPayload = { status?: string; error?: string };

const callInProgressStatuses = new Set(["in-progress", "ringing"]);
const leadStatusOptions = ["New", "Contacted", "Qualified", "Booked", "Follow-up", "Lost", "Do Not Call"];

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readActionPayload(response: Response): Promise<ActionPayload> {
  const payload = (await response.json()) as ActionPayload;
  if (!response.ok || payload.error) {
    throw new Error(payload.error || `Request failed with status ${response.status}.`);
  }
  return payload;
}

function formatDate(value: string, locale: Locale): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale === "cs" ? "cs-CZ" : "en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function localizeCallStatus(status: string, copy: Copy): string {
  return copy.callStatuses[status as keyof Copy["callStatuses"]] ?? status;
}

function localizeLeadStatus(status: string, copy: Copy): string {
  return copy.leadStatuses[status as keyof Copy["leadStatuses"]] ?? status;
}

function localizeConsentStatus(status: string, copy: Copy): string {
  return copy.consentStatuses[status as keyof Copy["consentStatuses"]] ?? status;
}

function localizeIntegrationStatus(status: string, copy: Copy): string {
  const normalized = status.toLowerCase();
  return copy.integrationStatuses[normalized as keyof Copy["integrationStatuses"]]
    ?? localizeCallStatus(status, copy);
}

function statusTone(status: string): "confirmed" | "detected" | "pending" | "unavailable" {
  const normalized = status.toLowerCase();
  if (normalized === "completed" || normalized === "qualified" || normalized === "granted" || normalized === "booked") {
    return "confirmed";
  }
  if (normalized === "failed" || normalized === "lost" || normalized === "do not call" || normalized === "do_not_call") {
    return "unavailable";
  }
  if (normalized === "in-progress" || normalized === "ringing" || normalized === "contacted" || normalized === "callback_requested") {
    return "detected";
  }
  return "pending";
}

function MetricCard({
  label,
  value,
  note,
  index,
}: {
  label: string;
  value: number;
  note: string;
  index: string;
}) {
  return (
    <article className="metric-card">
      <div className="metric-card__top">
        <span className="metric-card__index">{index}</span>
        <span className="metric-card__signal" aria-hidden="true" />
      </div>
      <p className="metric-card__label">{label}</p>
      <strong className="metric-card__value">{value.toLocaleString()}</strong>
      <span className="metric-card__note">{note}</span>
    </article>
  );
}

function SignalReadout({
  activeCount,
  copy,
}: {
  activeCount: number;
  copy: Copy;
}) {
  const hasActiveCall = activeCount > 0;
  return (
    <div className={`signal-readout${hasActiveCall ? " signal-readout--active" : ""}`}>
      <div className="signal-readout__top">
        <span className="signal-readout__label">{copy.signalReadout}</span>
        <StatusBadge tone={hasActiveCall ? "detected" : "pending"}>
          {hasActiveCall ? copy.inProgress : copy.idle}
        </StatusBadge>
      </div>
      <div className="signal-readout__visual" aria-hidden="true">
        <span className="signal-readout__ring signal-readout__ring--outer" />
        <span className="signal-readout__ring signal-readout__ring--middle" />
        <span className="signal-readout__ring signal-readout__ring--inner" />
        <span className="signal-readout__core"><span /></span>
        <span className="signal-readout__crosshair signal-readout__crosshair--horizontal" />
        <span className="signal-readout__crosshair signal-readout__crosshair--vertical" />
        <span className="signal-readout__scanline" />
        <span className="signal-readout__axis signal-readout__axis--top">01</span>
        <span className="signal-readout__axis signal-readout__axis--bottom">08</span>
      </div>
      <div className="signal-readout__state">
        <span className={`signal-readout__state-dot${hasActiveCall ? " is-active" : ""}`} />
        <span>{hasActiveCall ? `${activeCount} · ${copy.activeCallCount}` : copy.noActiveCalls}</span>
      </div>
      <p className="signal-readout__note">{copy.voiceAmplitudeUnavailable}</p>
    </div>
  );
}

function CallTable({
  calls,
  locale,
  copy,
}: {
  calls: Call[];
  locale: Locale;
  copy: Copy;
}) {
  if (calls.length === 0) {
    return <EmptyState title={copy.noCalls} description={copy.noCallsDescription} />;
  }

  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>{copy.callIdentifier}</th>
            <th>{copy.language}</th>
            <th>{copy.status}</th>
            <th>{copy.created}</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call) => (
            <tr key={call.id}>
              <td className="table-id">{call.call_sid ?? copy.pending}</td>
              <td><span className="language-code">{call.language || "—"}</span></td>
              <td>
                <StatusBadge tone={statusTone(call.status)}>
                  {localizeCallStatus(call.status, copy)}
                </StatusBadge>
              </td>
              <td className="table-date">{formatDate(call.created_at, locale)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function DashboardPage({
  section = "/dashboard",
}: {
  section?: string;
}) {
  const supabase = createSupabaseBrowser();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [organizationId, setOrganizationId] = useState("");
  const [orgName, setOrgName] = useState("");
  const [leads, setLeads] = useState<Lead[]>([]);
  const [calls, setCalls] = useState<Call[]>([]);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState("");
  const [locale, setLocale] = useState<Locale>("en");
  const [userId, setUserId] = useState("");
  const copy = translations[locale];

  const [twilio, setTwilio] = useState({
    accountSid: "",
    apiKeySid: "",
    apiKeySecret: "",
    webhookSigningSecret: "",
    mode: "production",
  });
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiMode, setGeminiMode] = useState("production");
  const [leadId, setLeadId] = useState("");
  const [fromPhoneNumber, setFromPhoneNumber] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [agentName, setAgentName] = useState("");
  const [welcomeGreeting, setWelcomeGreeting] = useState("");
  const [servicesSummary, setServicesSummary] = useState("");

  const activeCalls = useMemo(
    () => calls.filter((call) => callInProgressStatuses.has(call.status.toLowerCase())),
    [calls],
  );
  const organization = organizations.find((item) => item.id === organizationId);

  async function loadData(orgId: string, localeOverride: Locale = locale): Promise<boolean> {
    const localeCopy = translations[localeOverride];
    if (!orgId) {
      setOrganizationId("");
      setLeads([]);
      setCalls([]);
      setLoading(false);
      window.localStorage.removeItem("leadpulse.organizationId");
      return true;
    }

    setLoading(true);
    setFeedback(null);
    if (orgId !== organizationId) {
      setTwilio({
        accountSid: "",
        apiKeySid: "",
        apiKeySecret: "",
        webhookSigningSecret: "",
        mode: "production",
      });
      setGeminiKey("");
      setGeminiMode("production");
    }
    setAgentName("");
    setWelcomeGreeting("");
    setServicesSummary("");
    setOrganizationId(orgId);
    window.localStorage.setItem("leadpulse.organizationId", orgId);

    try {
      const [leadResult, callResult, agentResult] = await Promise.all([
        supabase
          .from("leads")
          .select("id,full_name,phone,status,consent_status")
          .eq("organization_id", orgId)
          .order("created_at", { ascending: false })
          .limit(50),
        supabase
          .from("calls")
          .select("id,call_sid,status,language,created_at")
          .eq("organization_id", orgId)
          .order("created_at", { ascending: false })
          .limit(50),
        supabase
          .from("agent_configs")
          .select("agent_name,welcome_greeting,services_summary")
          .eq("organization_id", orgId)
          .eq("language", localeOverride === "cs" ? "cs-CZ" : "en-US")
          .eq("is_active", true)
          .maybeSingle(),
      ]);

      const queryError = leadResult.error ?? callResult.error ?? agentResult.error;
      if (queryError) {
        setFeedback({ tone: "error", message: localeCopy.dashboardError, detail: queryError.message });
      }
      setLeads((leadResult.data as Lead[]) ?? []);
      setCalls((callResult.data as Call[]) ?? []);
      if (agentResult.data) {
        setAgentName(agentResult.data.agent_name ?? "");
        setWelcomeGreeting(agentResult.data.welcome_greeting ?? "");
        setServicesSummary(agentResult.data.services_summary ?? "");
      }
      return !queryError;
    } catch (error) {
      setLeads([]);
      setCalls([]);
      setFeedback({ tone: "error", message: localeCopy.dashboardError, detail: messageFromError(error) });
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function loadOrganizations(localeOverride: Locale = locale): Promise<boolean> {
    const localeCopy = translations[localeOverride];
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from("organizations")
        .select("id,name,is_demo")
        .order("name");
      if (error) {
        setOrganizations([]);
        setFeedback({ tone: "error", message: localeCopy.dashboardError, detail: error.message });
        setLoading(false);
        return false;
      }

      const rows = (data as Organization[]) ?? [];
      setOrganizations(rows);
      const savedId = window.localStorage.getItem("leadpulse.organizationId");
      const restored = rows.find((item) => item.id === savedId);
      const selected = restored ?? (!savedId && rows.length === 1 ? rows[0] : undefined);
      if (selected) {
        return loadData(selected.id, localeOverride);
      } else {
        setOrganizationId("");
        setLeads([]);
        setCalls([]);
        if (savedId && !restored) window.localStorage.removeItem("leadpulse.organizationId");
        setLoading(false);
        return true;
      }
    } catch (error) {
      setOrganizations([]);
      setFeedback({ tone: "error", message: localeCopy.dashboardError, detail: messageFromError(error) });
      setLoading(false);
      return false;
    }
  }

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (!active) return;
        if (error) {
          setFeedback({ tone: "error", message: copy.authError, detail: error.message });
          setLoading(false);
          return;
        }
        if (!data.session) {
          window.location.assign("/");
          return;
        }

        const authenticatedUserId = data.session.user.id;
        setUserId(authenticatedUserId);
        const savedLocale = window.localStorage.getItem(`leadpulse.locale.${authenticatedUserId}`);
        const preferredLocale = savedLocale === "en" || savedLocale === "cs" ? savedLocale : "en";
        setLocale(preferredLocale);
        document.documentElement.lang = preferredLocale;
        await loadOrganizations(preferredLocale);
      } catch (error) {
        if (!active) return;
        setFeedback({ tone: "error", message: copy.authError, detail: messageFromError(error) });
        setLoading(false);
      }
    }
    void initialize();
    return () => {
      active = false;
    };
  }, []);

  async function changeLocale(nextLocale: Locale) {
    setLocale(nextLocale);
    document.documentElement.lang = nextLocale;
    if (userId) window.localStorage.setItem(`leadpulse.locale.${userId}`, nextLocale);
    if (organizationId) await loadData(organizationId, nextLocale);
  }

  async function createOrganization() {
    setFeedback(null);
    if (!orgName.trim()) {
      setFeedback({ tone: "error", message: copy.organizationNameRequired });
      return;
    }
    setActionLoading("organization");
    try {
      const normalizedName = orgName.trim();
      const slug = normalizedName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "organization";
      const { data: createdOrganizationId, error } = await supabase.rpc(
        "create_organization_for_current_user",
        {
          p_name: normalizedName,
          p_slug: slug,
          p_industry: "Custom",
          p_default_language: locale === "cs" ? "cs-CZ" : "en-US",
          p_timezone: "UTC",
        },
      );
      if (error) throw error;
      if (typeof createdOrganizationId !== "string") {
        throw new Error("The organization creation request returned no organization ID.");
      }
      window.localStorage.setItem("leadpulse.organizationId", createdOrganizationId);
      const organizationsLoaded = await loadOrganizations(locale);
      const workspaceLoaded = organizationsLoaded && await loadData(createdOrganizationId, locale);
      setOrgName("");
      setFeedback({
        tone: workspaceLoaded ? "success" : "error",
        message: workspaceLoaded ? copy.organizationCreated : copy.organizationCreatedReloadFailed,
      });
    } catch (error) {
      setFeedback({ tone: "error", message: copy.organizationCreateFailed, detail: messageFromError(error) });
    } finally {
      setActionLoading("");
    }
  }

  async function integrationAction(
    provider: "twilio" | "gemini",
    action: "connect" | "verify" | "disconnect",
  ) {
    setFeedback(null);
    if (!organizationId) {
      setFeedback({ tone: "error", message: copy.selectOrganizationFirst });
      return;
    }
    setActionLoading(`${provider}-${action}`);
    const body = provider === "twilio"
      ? action === "disconnect" ? { mode: twilio.mode } : twilio
      : action === "disconnect" ? { mode: geminiMode } : { apiKey: geminiKey, mode: geminiMode };

    try {
      const response = await fetch(`/api/integrations/${provider}/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-organization-id": organizationId,
        },
        body: JSON.stringify(body),
      });
      const payload = await readActionPayload(response);
      const actionStatus = payload.status
        ? localizeIntegrationStatus(payload.status, copy)
        : copy.integrationUpdated;
      setFeedback({ tone: "success", message: actionStatus });
    } catch (error) {
      setFeedback({ tone: "error", message: copy.requestFailed, detail: messageFromError(error) });
    } finally {
      setActionLoading("");
    }
  }

  async function triggerCall() {
    setFeedback(null);
    if (!organizationId) {
      setFeedback({ tone: "error", message: copy.selectOrganizationFirst });
      return;
    }
    if (!leadId || !fromPhoneNumber || !idempotencyKey) {
      setFeedback({ tone: "error", message: copy.callFieldsRequired });
      return;
    }
    setActionLoading("call");
    try {
      const response = await fetch("/api/calls/trigger", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-organization-id": organizationId,
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          leadId,
          fromPhoneNumber,
          triggerType: "marketing",
          language: locale === "cs" ? "cs-CZ" : "en-US",
        }),
      });
      const payload = await readActionPayload(response);
      const result = payload.status
        ? `${copy.callStatus}: ${localizeCallStatus(payload.status, copy)}`
        : copy.requestFailed;
      setFeedback({ tone: "success", message: result });
      await loadData(organizationId);
    } catch (error) {
      setFeedback({ tone: "error", message: copy.requestFailed, detail: messageFromError(error) });
    } finally {
      setActionLoading("");
    }
  }

  async function updateLeadStatus(leadIdToUpdate: string, nextStatus: string) {
    if (!organizationId) {
      setFeedback({ tone: "error", message: copy.selectOrganizationFirst });
      return;
    }
    setFeedback(null);
    setActionLoading(`lead-${leadIdToUpdate}`);
    try {
      const { error } = await supabase.rpc("update_lead_status", {
        p_organization_id: organizationId,
        p_lead_id: leadIdToUpdate,
        p_status: nextStatus,
      });
      if (error) throw error;
      setFeedback({ tone: "success", message: copy.leadStatusUpdated });
      await loadData(organizationId);
    } catch (error) {
      setFeedback({ tone: "error", message: copy.requestFailed, detail: messageFromError(error) });
    } finally {
      setActionLoading("");
    }
  }

  async function saveAgentConfig() {
    if (!organizationId) {
      setFeedback({ tone: "error", message: copy.selectOrganizationFirst });
      return;
    }
    setFeedback(null);
    setActionLoading("agent");
    try {
      const { error } = await supabase.rpc("update_agent_config", {
        p_organization_id: organizationId,
        p_language: locale === "cs" ? "cs-CZ" : "en-US",
        p_agent_name: agentName,
        p_welcome_greeting: welcomeGreeting,
        p_services_summary: servicesSummary,
        p_qualification_goals: "",
        p_handoff_guidelines: "",
      });
      if (error) throw error;
      setFeedback({ tone: "success", message: copy.agentConfigurationSaved });
    } catch (error) {
      setFeedback({ tone: "error", message: copy.requestFailed, detail: messageFromError(error) });
    } finally {
      setActionLoading("");
    }
  }

  async function signOut() {
    const { error } = await supabase.auth.signOut();
    if (error) {
      setFeedback({ tone: "error", message: copy.requestFailed, detail: error.message });
      return;
    }
    window.location.assign("/");
  }

  const titleBySection: Record<string, string> = {
    "/dashboard": copy.commandCenter,
    "/dashboard/live-calls": copy.liveCalls,
    "/dashboard/leads": copy.leads,
    "/dashboard/conversations": copy.conversations,
    "/dashboard/playground": copy.playground,
    "/dashboard/test-center": copy.testCenter,
    "/dashboard/analytics": copy.analytics,
    "/dashboard/settings": copy.settings,
  };
  const pageTitle = titleBySection[section] ?? copy.commandCenter;

  const organizationControl = (
    <label className="organization-picker">
      <span className="visually-hidden">{copy.selectOrganization}</span>
      <span className="organization-picker__icon" aria-hidden="true">⌂</span>
      <select
        aria-label={copy.selectOrganization}
        value={organizationId}
        disabled={loading && organizations.length === 0}
        onChange={(event) => void loadData(event.target.value)}
      >
        <option value="">{copy.selectOrganization}</option>
        {organizations.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}{item.is_demo ? ` · ${copy.demoMode}` : ""}
          </option>
        ))}
      </select>
      <span className="organization-picker__chevron" aria-hidden="true">⌄</span>
    </label>
  );

  const organizationForm = (
    <Panel
      eyebrow={copy.organizationEyebrow}
      title={copy.organization}
      action={
        <StatusBadge tone={organizationId ? "confirmed" : "pending"}>
          {organizationId ? copy.selected : copy.selectionRequired}
        </StatusBadge>
      }
      className="organization-panel"
    >
      <p className="panel__description">{copy.systemNote}</p>
      <form className="organization-form" onSubmit={(event) => { event.preventDefault(); void createOrganization(); }}>
        <label htmlFor="organization-name">{copy.organizationName}
          <input
            id="organization-name"
            name="organization-name"
            autoComplete="organization"
            value={orgName}
            onChange={(event) => setOrgName(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={actionLoading === "organization"}>
          {actionLoading === "organization" ? copy.creatingOrganization : copy.createOrganization}
        </Button>
      </form>
    </Panel>
  );

  function renderLeads() {
    if (!organizationId) {
      return <EmptyState title={copy.noOrganization} description={copy.selectOrganizationFirst} />;
    }
    if (leads.length === 0) {
      return <EmptyState title={copy.noLeads} description={copy.noLeadsDescription} />;
    }
    return (
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr><th>{copy.name}</th><th>{copy.phone}</th><th>{copy.leadStatusLabel}</th><th>{copy.consent}</th></tr>
          </thead>
          <tbody>
            {leads.map((lead) => (
              <tr key={lead.id}>
                <td>{lead.full_name ?? "—"}</td>
                <td className="table-date">{lead.phone ?? "—"}</td>
                <td>
                  <select
                    className="table-select"
                    aria-label={`${copy.leadStatusLabel}: ${lead.full_name ?? lead.phone ?? lead.id}`}
                    value={lead.status}
                    disabled={actionLoading === `lead-${lead.id}`}
                    onChange={(event) => void updateLeadStatus(lead.id, event.target.value)}
                  >
                    {leadStatusOptions.map((item) => (
                      <option key={item} value={item}>{localizeLeadStatus(item, copy)}</option>
                    ))}
                    {!leadStatusOptions.includes(lead.status) && (
                      <option value={lead.status}>{localizeLeadStatus(lead.status, copy)}</option>
                    )}
                  </select>
                </td>
                <td>
                  <StatusBadge tone={statusTone(lead.consent_status)}>
                    {localizeConsentStatus(lead.consent_status, copy)}
                  </StatusBadge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function renderCallHistory() {
    return organizationId
      ? <CallTable calls={calls} locale={locale} copy={copy} />
      : <EmptyState title={copy.noOrganization} description={copy.selectOrganizationFirst} />;
  }

  function renderCommand() {
    const qualifiedLeads = leads.filter((lead) => lead.status.toLowerCase() === "qualified").length;
    const recentCalls = calls.slice(0, 5);
    return (
      <>
        <section className="command-hero">
          <div className="command-hero__copy">
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.operations}</p>
            <h2>{copy.commandIntro}</h2>
            <p className="command-hero__note">{copy.recordsWindow}</p>
            <div className="command-hero__meta">
              <span className="command-hero__meta-dot" />
              {organization?.name ?? copy.noOrganization}
            </div>
          </div>
          <SignalReadout activeCount={activeCalls.length} copy={copy} />
          <span className="command-hero__index" aria-hidden="true">LP / 01</span>
        </section>

        <div className="metric-grid">
          <MetricCard label={copy.callsLoaded} value={calls.length} note={copy.recordsWindow} index="01" />
          <MetricCard label={copy.activeCalls} value={activeCalls.length} note={copy.callState} index="02" />
          <MetricCard label={copy.leadsLoaded} value={leads.length} note={copy.recordsWindow} index="03" />
          <MetricCard label={copy.qualifiedLeads} value={qualifiedLeads} note={copy.loaded} index="04" />
        </div>

        <div className="content-grid content-grid--command">
          <Panel
            eyebrow={copy.recentActivity}
            title={copy.recentCalls}
            action={<Link className="text-link" href="/dashboard/live-calls">{copy.openCalls}<span aria-hidden="true">↗</span></Link>}
            className="activity-panel"
          >
            {!organizationId ? (
              <EmptyState title={copy.noOrganization} description={copy.selectOrganizationFirst} />
            ) : recentCalls.length === 0 ? (
              <EmptyState title={copy.noRecentActivity} description={copy.noRecentActivityDescription} />
            ) : (
              <div className="activity-list">
                {recentCalls.map((call, index) => (
                  <div className="activity-row" key={call.id}>
                    <span className="activity-row__index">{String(index + 1).padStart(2, "0")}</span>
                    <span className={`activity-row__marker activity-row__marker--${statusTone(call.status)}`} />
                    <span className="activity-row__detail">
                      <strong>{call.call_sid ?? copy.pending}</strong>
                      <small>{formatDate(call.created_at, locale)}</small>
                    </span>
                    <StatusBadge tone={statusTone(call.status)}>{localizeCallStatus(call.status, copy)}</StatusBadge>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel eyebrow={copy.quickAccess} title={copy.currentWorkspace} className="quick-panel">
            <p className="panel__description">{copy.quickAccessDescription}</p>
            <div className="quick-links">
              <Link href="/dashboard/live-calls"><span className="quick-link__icon">↗</span>{copy.openCalls}<span className="quick-link__arrow">→</span></Link>
              <Link href="/dashboard/leads"><span className="quick-link__icon">◉</span>{copy.openLeads}<span className="quick-link__arrow">→</span></Link>
              <Link href="/dashboard/settings"><span className="quick-link__icon">⌘</span>{copy.openSettings}<span className="quick-link__arrow">→</span></Link>
            </div>
          </Panel>
        </div>
        {organizationForm}
        <OutboundCallForm
          copy={copy}
          leadId={leadId}
          setLeadId={setLeadId}
          fromPhoneNumber={fromPhoneNumber}
          setFromPhoneNumber={setFromPhoneNumber}
          idempotencyKey={idempotencyKey}
          setIdempotencyKey={setIdempotencyKey}
          loading={actionLoading === "call"}
          onSubmit={triggerCall}
        />
      </>
    );
  }

  function renderLiveCalls() {
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.callOperations}</p>
            <h2>{copy.liveCallIntro}</h2>
          </div>
          <span className="section-intro__count">{String(calls.length).padStart(2, "0")} <small>/ 50</small></span>
        </section>
        <div className="live-call-grid">
          <Panel eyebrow={copy.signalStatus} title={copy.callState} className="live-signal-panel">
            <SignalReadout activeCount={activeCalls.length} copy={copy} />
            <p className="panel__description live-signal-panel__description">
              {activeCalls.length > 0 ? copy.activeCallCount : copy.activeCallUnavailable}
            </p>
          </Panel>
          <OutboundCallForm
            copy={copy}
            leadId={leadId}
            setLeadId={setLeadId}
            fromPhoneNumber={fromPhoneNumber}
            setFromPhoneNumber={setFromPhoneNumber}
            idempotencyKey={idempotencyKey}
            setIdempotencyKey={setIdempotencyKey}
            loading={actionLoading === "call"}
            onSubmit={triggerCall}
          />
        </div>
        <Panel eyebrow={copy.recordsWindow} title={copy.callHistory} className="table-panel">
          <p className="panel__description">{copy.callsDescription}</p>
          {renderCallHistory()}
        </Panel>
      </>
    );
  }

  function renderAnalytics() {
    const counts = calls.reduce<Record<string, number>>((result, call) => {
      result[call.status] = (result[call.status] ?? 0) + 1;
      return result;
    }, {});
    const distribution = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.analytics}</p>
            <h2>{copy.analyticsOverview}</h2>
            <p className="section-intro__description">{copy.analyticsDescription}</p>
          </div>
          <span className="section-intro__count">{String(calls.length).padStart(2, "0")} <small>/ 50</small></span>
        </section>
        <div className="analytics-grid">
          <Panel
            eyebrow={copy.recordsInSnapshot}
            title={copy.statusDistribution}
            action={<span className="snapshot-label">{copy.recordCountNote}</span>}
            className="distribution-panel"
          >
            {!organizationId || calls.length === 0 ? (
              <EmptyState
                title={!organizationId ? copy.noOrganization : copy.noAnalytics}
                description={!organizationId ? copy.selectOrganizationFirst : copy.noAnalyticsDescription}
              />
            ) : (
              <div className="distribution-list">
                {distribution.map(([status, count]) => (
                  <div className="distribution-row" key={status}>
                    <div className="distribution-row__label">
                      <StatusBadge tone={statusTone(status)}>{localizeCallStatus(status, copy)}</StatusBadge>
                      <span>{count.toLocaleString()} / {calls.length.toLocaleString()}</span>
                    </div>
                    <div
                      className="distribution-row__track"
                      role="img"
                      aria-label={`${localizeCallStatus(status, copy)}: ${count} / ${calls.length}`}
                    >
                      <span style={{ width: `${(count / calls.length) * 100}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>
          <div className="analytics-side">
            <MetricCard label={copy.callsLoaded} value={calls.length} note={copy.recordCountNote} index="01" />
            <MetricCard label={copy.leadsLoaded} value={leads.length} note={copy.recordsWindow} index="02" />
            <MetricCard label={copy.qualifiedLeads} value={leads.filter((lead) => lead.status.toLowerCase() === "qualified").length} note={copy.loaded} index="03" />
          </div>
        </div>
        <Panel eyebrow={copy.recentActivity} title={copy.callHistory} className="table-panel">
          {renderCallHistory()}
        </Panel>
      </>
    );
  }

  function renderSettings() {
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.workspace}</p>
            <h2>{copy.settings}</h2>
            <p className="section-intro__description">{copy.systemNote}</p>
          </div>
        </section>
        {organizationForm}
        <div className="integration-grid">
          <Panel eyebrow={copy.communication} title={copy.twilioIntegration} className="settings-card">
            <label htmlFor="twilio-account-sid">{copy.accountSid}
              <input id="twilio-account-sid" name="twilio-account-sid" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} inputMode="text" value={twilio.accountSid} onChange={(event) => setTwilio({ ...twilio, accountSid: event.target.value })} />
            </label>
            <label htmlFor="twilio-api-key-sid">{copy.apiKeySid}
              <input id="twilio-api-key-sid" name="twilio-api-key-sid" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} inputMode="text" value={twilio.apiKeySid} onChange={(event) => setTwilio({ ...twilio, apiKeySid: event.target.value })} />
            </label>
            <label htmlFor="twilio-api-key-secret">{copy.apiKeySecret}
              <input id="twilio-api-key-secret" name="twilio-api-key-secret" type="password" autoComplete="new-password" value={twilio.apiKeySecret} onChange={(event) => setTwilio({ ...twilio, apiKeySecret: event.target.value })} />
            </label>
            <label htmlFor="twilio-webhook-secret">{copy.webhookSigningSecret}
              <input id="twilio-webhook-secret" name="twilio-webhook-signing-secret" type="password" autoComplete="new-password" value={twilio.webhookSigningSecret} onChange={(event) => setTwilio({ ...twilio, webhookSigningSecret: event.target.value })} />
            </label>
            <label htmlFor="twilio-mode">{copy.mode}
              <select id="twilio-mode" value={twilio.mode} onChange={(event) => setTwilio({ ...twilio, mode: event.target.value })}>
                <option value="production">{copy.production}</option>
                <option value="demo">{copy.demoMode}</option>
              </select>
            </label>
            <div className="button-row">
              <Button onClick={() => void integrationAction("twilio", "connect")} disabled={actionLoading.startsWith("twilio-")}>
                {actionLoading === "twilio-connect" ? copy.connecting : copy.connect}
              </Button>
              <Button variant="secondary" onClick={() => void integrationAction("twilio", "verify")} disabled={actionLoading.startsWith("twilio-")}>
                {actionLoading === "twilio-verify" ? copy.verifying : copy.verify}
              </Button>
              <Button variant="ghost" onClick={() => void integrationAction("twilio", "disconnect")} disabled={actionLoading.startsWith("twilio-")}>
                {actionLoading === "twilio-disconnect" ? copy.disconnecting : copy.disconnect}
              </Button>
            </div>
          </Panel>
          <Panel eyebrow={copy.intelligence} title={copy.geminiIntegration} className="settings-card">
            <label htmlFor="gemini-api-key">{copy.geminiApiKey}
              <input id="gemini-api-key" name="gemini-api-key" type="password" autoComplete="new-password" value={geminiKey} onChange={(event) => setGeminiKey(event.target.value)} />
            </label>
            <label htmlFor="gemini-mode">{copy.mode}
              <select id="gemini-mode" value={geminiMode} onChange={(event) => setGeminiMode(event.target.value)}>
                <option value="production">{copy.production}</option>
                <option value="demo">{copy.demoMode}</option>
              </select>
            </label>
            <div className="button-row">
              <Button onClick={() => void integrationAction("gemini", "connect")} disabled={actionLoading.startsWith("gemini-")}>
                {actionLoading === "gemini-connect" ? copy.connecting : copy.connect}
              </Button>
              <Button variant="secondary" onClick={() => void integrationAction("gemini", "verify")} disabled={actionLoading.startsWith("gemini-")}>
                {actionLoading === "gemini-verify" ? copy.verifying : copy.verify}
              </Button>
              <Button variant="ghost" onClick={() => void integrationAction("gemini", "disconnect")} disabled={actionLoading.startsWith("gemini-")}>
                {actionLoading === "gemini-disconnect" ? copy.disconnecting : copy.disconnect}
              </Button>
            </div>
          </Panel>
        </div>
        <Panel eyebrow={copy.voiceAgent} title={copy.agentConfiguration} className="settings-card agent-config">
          <div className="form-grid">
            <label htmlFor="agent-name">{copy.agentName}
              <input id="agent-name" value={agentName} onChange={(event) => setAgentName(event.target.value)} />
            </label>
            <label htmlFor="welcome-greeting">{copy.welcomeGreeting}
              <input id="welcome-greeting" value={welcomeGreeting} onChange={(event) => setWelcomeGreeting(event.target.value)} />
            </label>
            <label htmlFor="services-summary">{copy.servicesSummary}
              <input id="services-summary" value={servicesSummary} onChange={(event) => setServicesSummary(event.target.value)} />
            </label>
          </div>
          <Button onClick={() => void saveAgentConfig()} disabled={actionLoading === "agent"}>
            {actionLoading === "agent" ? copy.saving : copy.saveAgentConfiguration}
          </Button>
        </Panel>
      </>
    );
  }

  function renderConversations() {
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.conversations}</p>
            <h2>{copy.conversationHistory}</h2>
            <p className="section-intro__description">{copy.conversationOverview}</p>
          </div>
        </section>
        <Panel eyebrow={copy.transcriptUnavailable} title={copy.voiceFeedUnavailable} className="unavailable-panel">
          <EmptyState title={copy.transcriptUnavailable} description={copy.transcriptUnavailableDescription} />
        </Panel>
        <Panel eyebrow={copy.recordsWindow} title={copy.callHistory} className="table-panel">
          {renderCallHistory()}
        </Panel>
      </>
    );
  }

  function renderPlayground() {
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />Demo</p>
            <h2>{copy.playground}</h2>
          </div>
        </section>
        <AIPlayground
          organizationId={organizationId}
          locale={locale}
          copy={copy}
        />
      </>
    );
  }

  function renderTestCenter() {
    return (
      <>
        <section className="section-intro">
          <div>
            <p className="section-eyebrow"><span className="section-eyebrow__line" />Demo</p>
            <h2>{copy.testCenter}</h2>
          </div>
        </section>
        <AITestCenter
          organizationId={organizationId}
          locale={locale}
          copy={copy}
        />
      </>
    );
  }

  return (
    <AppShell
      organizationName={organization?.name ?? ""}
      organizationIsDemo={organization?.is_demo ?? false}
      organizationControl={organizationControl}
      pageTitle={pageTitle}
      onSignOut={() => void signOut()}
      activeSection={section}
      locale={locale}
      onLocaleChange={(nextLocale) => void changeLocale(nextLocale)}
      copy={copy}
    >
      {loading ? (
        <LoadingState label={copy.loadingWorkspace} />
      ) : (
        <>
          {feedback && (
            <div className={`feedback feedback--${feedback.tone}`} role={feedback.tone === "error" ? "alert" : "status"}>
              <span className="feedback__indicator" aria-hidden="true" />
              <div>
                <strong>{feedback.message}</strong>
                {feedback.detail && (
                  <details>
                    <summary>{copy.serverDetail}</summary>
                    <code>{feedback.detail}</code>
                  </details>
                )}
              </div>
            </div>
          )}

          {section === "/dashboard" && renderCommand()}
          {section === "/dashboard/live-calls" && renderLiveCalls()}
          {section === "/dashboard/leads" && (
            <>
              <section className="section-intro">
                <div>
                  <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.leadsWorkspace}</p>
                  <h2>{copy.leadRecords}</h2>
                  <p className="section-intro__description">{copy.leadOverview}</p>
                </div>
                <span className="section-intro__count">{String(leads.length).padStart(2, "0")} <small>/ 50</small></span>
              </section>
              <Panel eyebrow={copy.recordsWindow} title={copy.leadRecords} className="table-panel">
                {organizationId ? renderLeads() : <EmptyState title={copy.noOrganization} description={copy.selectOrganizationFirst} />}
              </Panel>
            </>
          )}
          {section === "/dashboard/conversations" && renderConversations()}
          {section === "/dashboard/playground" && renderPlayground()}
          {section === "/dashboard/test-center" && renderTestCenter()}
          {section === "/dashboard/analytics" && renderAnalytics()}
          {section === "/dashboard/settings" && renderSettings()}
        </>
      )}
    </AppShell>
  );
}

function OutboundCallForm({
  copy,
  leadId,
  setLeadId,
  fromPhoneNumber,
  setFromPhoneNumber,
  idempotencyKey,
  setIdempotencyKey,
  loading,
  onSubmit,
}: {
  copy: Copy;
  leadId: string;
  setLeadId: (value: string) => void;
  fromPhoneNumber: string;
  setFromPhoneNumber: (value: string) => void;
  idempotencyKey: string;
  setIdempotencyKey: (value: string) => void;
  loading: boolean;
  onSubmit: () => void;
}) {
  return (
    <Panel eyebrow={copy.callOperations} title={copy.outboundCall} className="outbound-panel">
      <p className="panel__description">{copy.outboundCallDescription}</p>
      <form className="form-grid outbound-form" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
        <label htmlFor="outbound-lead-id">{copy.leadId}
          <input id="outbound-lead-id" value={leadId} onChange={(event) => setLeadId(event.target.value)} />
        </label>
        <label htmlFor="outbound-from-number">{copy.fromPhoneNumber}
          <input id="outbound-from-number" type="tel" autoComplete="tel" placeholder="+420…" value={fromPhoneNumber} onChange={(event) => setFromPhoneNumber(event.target.value)} />
        </label>
        <label htmlFor="outbound-idempotency-key">{copy.idempotencyKey}
          <input id="outbound-idempotency-key" autoComplete="off" value={idempotencyKey} onChange={(event) => setIdempotencyKey(event.target.value)} />
        </label>
        <Button type="submit" disabled={loading}>
          {loading ? copy.requestingCall : copy.requestCall}
        </Button>
      </form>
    </Panel>
  );
}
