"use client";

import { useEffect, useState } from "react";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { AppShell } from "@/components/app-shell";
import { Button, EmptyState, LoadingState, Panel, StatusBadge } from "@/components/ui";
import { translations, type Locale } from "@/lib/i18n";

type Organization = { id: string; name: string; is_demo: boolean };
type Lead = { id: string; full_name: string | null; phone: string | null; status: string; consent_status: string };
type Call = { id: string; call_sid: string | null; status: string; language: string; created_at: string };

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
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState("");
  const [locale, setLocale] = useState<Locale>("en");
  const copy = translations[locale];

  useEffect(() => {
    const savedLocale = window.localStorage.getItem("leadpulse.locale");
    if (savedLocale === "en" || savedLocale === "cs") setLocale(savedLocale);
  }, []);

  async function changeLocale(nextLocale: Locale) {
    setLocale(nextLocale);
    window.localStorage.setItem("leadpulse.locale", nextLocale);
    document.documentElement.lang = nextLocale;
    if (organizationId) {
      await supabase
        .from("organizations")
        .update({ default_language: nextLocale === "cs" ? "cs-CZ" : "en-US" })
        .eq("id", organizationId);
      await loadData(organizationId);
    }
  }

  const [twilio, setTwilio] = useState({
    accountSid: "", apiKeySid: "", apiKeySecret: "", webhookSigningSecret: "", mode: "production",
  });
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiMode, setGeminiMode] = useState("production");
  const [leadId, setLeadId] = useState("");
  const [fromPhoneNumber, setFromPhoneNumber] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [agentName, setAgentName] = useState("Alex");
  const [welcomeGreeting, setWelcomeGreeting] = useState("");
  const [servicesSummary, setServicesSummary] = useState("");

  async function loadOrganizations() {
    setLoading(true);
    const { data, error } = await supabase
      .from("organizations")
      .select("id,name,is_demo")
      .order("name");
    if (error) {
      setStatus(error.message);
      setOrganizations([]);
      setLoading(false);
      return;
    }
    const rows = (data as Organization[]) ?? [];
    setOrganizations(rows);
    const savedId = window.localStorage.getItem("leadpulse.organizationId");
    const restored = rows.find((item) => item.id === savedId);
    if (!organizationId && restored) await loadData(restored.id);
    else if (!organizationId && rows.length === 1) await loadData(rows[0].id);
    setLoading(false);
  }

  async function loadData(orgId: string) {
    setLoading(true);
    setStatus("");
    setOrganizationId(orgId);
    window.localStorage.setItem("leadpulse.organizationId", orgId);
    const [leadResult, callResult, agentResult] = await Promise.all([
      supabase.from("leads").select("id,full_name,phone,status,consent_status").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50),
      supabase.from("calls").select("id,call_sid,status,language,created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50),
      supabase.from("agent_configs").select("agent_name,welcome_greeting,services_summary").eq("organization_id", orgId).eq("language", locale === "cs" ? "cs-CZ" : "en-US").eq("is_active", true).maybeSingle(),
    ]);
    if (leadResult.error || callResult.error || agentResult.error) {
      setStatus(leadResult.error?.message ?? callResult.error?.message ?? agentResult.error?.message ?? "Could not load workspace.");
    }
    setLeads((leadResult.data as Lead[]) ?? []);
    setCalls((callResult.data as Call[]) ?? []);
    if (agentResult.data) {
      setAgentName(agentResult.data.agent_name);
      setWelcomeGreeting(agentResult.data.welcome_greeting ?? "");
      setServicesSummary(agentResult.data.services_summary ?? "");
    }
    setLoading(false);
  }

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      if (!data.session) window.location.assign("/");
      else void loadOrganizations();
    });
  }, []);

  async function createOrganization() {
    setStatus("");
    if (!orgName.trim()) {
      setStatus("Organization name is required.");
      return;
    }
    setActionLoading("organization");
    const slug = orgName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const { data: createdOrganizationId, error } = await supabase.rpc(
      "create_organization_for_current_user",
      {
        p_name: orgName.trim(),
        p_slug: slug,
        p_industry: "Custom",
        p_default_language: locale === "cs" ? "cs-CZ" : "en-US",
        p_timezone: "UTC",
      },
    );
    setActionLoading("");
    if (error || typeof createdOrganizationId !== "string") {
      setStatus(error?.message ?? "Could not create organization.");
      return;
    }
    await loadOrganizations();
    await loadData(createdOrganizationId);
    setOrgName("");
    setStatus("Organization created.");
  }

  async function integrationAction(provider: "twilio" | "gemini", action: "connect" | "verify" | "disconnect") {
    setStatus("");
    if (!organizationId) {
      setStatus("Select or create an organization.");
      return;
    }
    setActionLoading(`${provider}-${action}`);
    const body = provider === "twilio"
      ? action === "disconnect" ? { mode: twilio.mode } : twilio
      : action === "disconnect" ? { mode: geminiMode } : { apiKey: geminiKey, mode: geminiMode };
    const response = await fetch(`/api/integrations/${provider}/${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-organization-id": organizationId,
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({ error: "Invalid server response." }));
    setActionLoading("");
    setStatus(payload.error ?? payload.status ?? "Integration updated.");
  }

  async function triggerCall() {
    setStatus("");
    if (!organizationId || !leadId || !fromPhoneNumber || !idempotencyKey) {
      setStatus("Organization, lead, source phone, and idempotency key are required.");
      return;
    }
    setActionLoading("call");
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
    const payload = await response.json().catch(() => ({ error: "Invalid server response." }));
    setActionLoading("");
    setStatus(payload.error ?? `Call status: ${payload.status}`);
    if (organizationId) await loadData(organizationId);
  }

  async function updateLeadStatus(leadIdToUpdate: string, nextStatus: string) {
    if (!organizationId) return;
    setActionLoading(`lead-${leadIdToUpdate}`);
    const { error } = await supabase.rpc("update_lead_status", {
      p_organization_id: organizationId,
      p_lead_id: leadIdToUpdate,
      p_status: nextStatus,
    });
    setActionLoading("");
    if (error) {
      setStatus(error.message);
      return;
    }
    setStatus("Lead status updated.");
    await loadData(organizationId);
  }

  async function saveAgentConfig() {
    if (!organizationId) {
      setStatus("Select or create an organization.");
      return;
    }
    setActionLoading("agent");
    const { error } = await supabase.rpc("update_agent_config", {
      p_organization_id: organizationId,
      p_language: locale === "cs" ? "cs-CZ" : "en-US",
      p_agent_name: agentName,
      p_welcome_greeting: welcomeGreeting,
      p_services_summary: servicesSummary,
      p_qualification_goals: "",
      p_handoff_guidelines: "",
    });
    setActionLoading("");
    setStatus(error ? error.message : "Agent configuration saved.");
  }

  async function signOut() {
    await supabase.auth.signOut();
    window.location.assign("/");
  }

  return (
    <AppShell
      organizationName={organizations.find((item) => item.id === organizationId)?.name ?? orgName}
      organizationIsDemo={organizations.find((item) => item.id === organizationId)?.is_demo ?? false}
      pageTitle={section === "/dashboard" ? copy.commandCenter : copy[section.split("/").pop() === "live-calls" ? "liveCalls" : section.split("/").pop() === "conversations" ? "conversations" : section.split("/").pop() === "analytics" ? "analytics" : section.split("/").pop() === "settings" ? "settings" : "leads"]}
      onSignOut={signOut}
      activeSection={section}
      locale={locale}
      onLocaleChange={changeLocale}
    >
      {loading ? (
        <LoadingState label="Loading workspace" />
      ) : (
        <>
      {(section === "/dashboard" || section === "/dashboard/settings") && <Panel
        eyebrow="Tenant"
        title="Organization"
        action={<StatusBadge tone={organizationId ? "confirmed" : "pending"}>{organizationId ? "Selected" : "Selection required"}</StatusBadge>}
        className="organization-panel"
      >
        <label>
          Selected organization
          <select value={organizationId} onChange={(event) => loadData(event.target.value)}>
            <option value="">Select organization</option>
            {organizations.map((organization) => (
              <option key={organization.id} value={organization.id}>
                {organization.name}{organization.is_demo ? " (demo)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          New organization name
          <input value={orgName} onChange={(event) => setOrgName(event.target.value)} />
        </label>
        <Button onClick={createOrganization} disabled={actionLoading === "organization"}>{actionLoading === "organization" ? "Creating…" : copy.createOrganization}</Button>
      </Panel>}

      {status && <p className="status-message" role="status">{status}</p>}

      {section === "/dashboard/settings" && <div className="integration-grid">
        <Panel eyebrow="Communication" title="Twilio integration">
          <label>Account SID<input value={twilio.accountSid} onChange={(event) => setTwilio({ ...twilio, accountSid: event.target.value })} /></label>
          <label>API Key SID<input value={twilio.apiKeySid} onChange={(event) => setTwilio({ ...twilio, apiKeySid: event.target.value })} /></label>
          <label>API Key Secret<input type="password" value={twilio.apiKeySecret} onChange={(event) => setTwilio({ ...twilio, apiKeySecret: event.target.value })} /></label>
          <label>Webhook signing secret<input type="password" value={twilio.webhookSigningSecret} onChange={(event) => setTwilio({ ...twilio, webhookSigningSecret: event.target.value })} /></label>
          <label>Mode<select value={twilio.mode} onChange={(event) => setTwilio({ ...twilio, mode: event.target.value })}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="button-row">
            <Button onClick={() => integrationAction("twilio", "connect")} disabled={actionLoading.startsWith("twilio-")}>{actionLoading === "twilio-connect" ? "Connecting…" : "Connect"}</Button>
            <Button variant="secondary" onClick={() => integrationAction("twilio", "verify")} disabled={actionLoading.startsWith("twilio-")}>{actionLoading === "twilio-verify" ? "Verifying…" : "Verify"}</Button>
            <Button variant="ghost" onClick={() => integrationAction("twilio", "disconnect")} disabled={actionLoading.startsWith("twilio-")}>{actionLoading === "twilio-disconnect" ? "Disconnecting…" : "Disconnect"}</Button>
          </div>
        </Panel>

        <Panel eyebrow="Intelligence" title="Gemini integration">
          <label>Gemini API key<input type="password" value={geminiKey} onChange={(event) => setGeminiKey(event.target.value)} /></label>
          <label>Mode<select value={geminiMode} onChange={(event) => setGeminiMode(event.target.value)}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="button-row">
            <Button onClick={() => integrationAction("gemini", "connect")} disabled={actionLoading.startsWith("gemini-")}>{actionLoading === "gemini-connect" ? "Connecting…" : "Connect"}</Button>
            <Button variant="secondary" onClick={() => integrationAction("gemini", "verify")} disabled={actionLoading.startsWith("gemini-")}>{actionLoading === "gemini-verify" ? "Verifying…" : "Verify"}</Button>
            <Button variant="ghost" onClick={() => integrationAction("gemini", "disconnect")} disabled={actionLoading.startsWith("gemini-")}>{actionLoading === "gemini-disconnect" ? "Disconnecting…" : "Disconnect"}</Button>
          </div>
        </Panel>
      </div>}

      {section === "/dashboard/settings" && <Panel eyebrow="Voice agent" title="Agent configuration">
        <div className="form-grid">
          <label>Agent name
            <input value={agentName} onChange={(event) => setAgentName(event.target.value)} />
          </label>
          <label>Welcome greeting
            <input value={welcomeGreeting} onChange={(event) => setWelcomeGreeting(event.target.value)} />
          </label>
          <label>Services summary
            <input value={servicesSummary} onChange={(event) => setServicesSummary(event.target.value)} />
          </label>
        </div>
        <Button onClick={saveAgentConfig} disabled={actionLoading === "agent"}>
          {actionLoading === "agent" ? "Saving…" : "Save agent configuration"}
        </Button>
      </Panel>}

      {(section === "/dashboard/live-calls" || section === "/dashboard") && <Panel eyebrow="Action" title="Trigger outbound call">
        <div className="form-grid">
          <label>Lead ID<input value={leadId} onChange={(event) => setLeadId(event.target.value)} /></label>
          <label>From phone number<input value={fromPhoneNumber} onChange={(event) => setFromPhoneNumber(event.target.value)} placeholder="+420..." /></label>
          <label>Idempotency key<input value={idempotencyKey} onChange={(event) => setIdempotencyKey(event.target.value)} /></label>
        </div>
        <Button onClick={triggerCall} disabled={actionLoading === "call"}>{actionLoading === "call" ? "Requesting…" : "Request call"}</Button>
      </Panel>}

      {(section === "/dashboard/leads" || section === "/dashboard") && <Panel eyebrow="Records" title="Leads">
        {leads.length === 0 ? (
          <EmptyState title="No leads in this workspace" description="Leads created by the voice system will appear here." />
        ) : (
        <div className="table-wrap">
        <table className="data-table">
          <thead><tr><th>Name</th><th>Phone</th><th>Status</th><th>Consent</th></tr></thead>
          <tbody>{leads.map((lead) => (
            <tr key={lead.id}>
              <td>{lead.full_name ?? "—"}</td>
              <td>{lead.phone ?? "—"}</td>
              <td>
                <select
                  aria-label={`Lead status for ${lead.full_name ?? lead.phone ?? lead.id}`}
                  value={lead.status}
                  disabled={actionLoading === `lead-${lead.id}`}
                  onChange={(event) => updateLeadStatus(lead.id, event.target.value)}
                >
                  {["New", "Contacted", "Qualified", "Booked", "Follow-up", "Lost", "Do Not Call"].map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
              </td>
              <td>{lead.consent_status}</td>
            </tr>
          ))}</tbody>
        </table>
        </div>
        )}
      </Panel>}

      {(section === "/dashboard/live-calls" || section === "/dashboard/conversations" || section === "/dashboard/analytics" || section === "/dashboard") && <Panel eyebrow="History" title="Calls">
        {calls.length === 0 ? (
          <EmptyState title="No calls recorded" description="Call activity for the selected organization will appear here." />
        ) : (
        <div className="table-wrap">
        <table className="data-table">
          <thead><tr><th>Call SID</th><th>Language</th><th>Status</th><th>Created</th></tr></thead>
          <tbody>{calls.map((call) => (
            <tr key={call.id}>
              <td>{call.call_sid ?? "Pending"}</td>
              <td>{call.language}</td>
              <td>{call.status}</td>
              <td>{new Date(call.created_at).toLocaleString()}</td>
            </tr>
          ))}</tbody>
        </table>
        </div>
        )}
      </Panel>}
        </>
      )}
    </AppShell>
  );
}
