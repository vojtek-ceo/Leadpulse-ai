"use client";

import { useEffect, useState } from "react";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { AppShell } from "@/components/app-shell";
import { Button, EmptyState, LoadingState, Panel, StatusBadge } from "@/components/ui";

type Organization = { id: string; name: string; is_demo: boolean };
type Lead = { id: string; full_name: string | null; phone: string | null; status: string; consent_status: string };
type Call = { id: string; call_sid: string | null; status: string; language: string; created_at: string };

export default function DashboardPage() {
  const supabase = createSupabaseBrowser();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [organizationId, setOrganizationId] = useState("");
  const [orgName, setOrgName] = useState("");
  const [leads, setLeads] = useState<Lead[]>([]);
  const [calls, setCalls] = useState<Call[]>([]);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);

  const [twilio, setTwilio] = useState({
    accountSid: "", apiKeySid: "", apiKeySecret: "", webhookSigningSecret: "", mode: "production",
  });
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiMode, setGeminiMode] = useState("production");
  const [leadId, setLeadId] = useState("");
  const [fromPhoneNumber, setFromPhoneNumber] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");

  async function loadOrganizations() {
    const { data } = await supabase
      .from("organizations")
      .select("id,name,is_demo")
      .order("name");
    setOrganizations((data as Organization[]) ?? []);
    setLoading(false);
  }

  async function loadData(orgId: string) {
    setOrganizationId(orgId);
    const [leadResult, callResult] = await Promise.all([
      supabase.from("leads").select("id,full_name,phone,status,consent_status").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50),
      supabase.from("calls").select("id,call_sid,status,language,created_at").eq("organization_id", orgId).order("created_at", { ascending: false }).limit(50),
    ]);
    setLeads((leadResult.data as Lead[]) ?? []);
    setCalls((callResult.data as Call[]) ?? []);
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
    const slug = orgName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const { data: organizationId, error } = await supabase.rpc(
      "create_organization_for_current_user",
      {
        p_name: orgName.trim(),
        p_slug: slug,
        p_industry: "Custom",
        p_default_language: "en-US",
        p_timezone: "UTC",
      },
    );
    if (error || typeof organizationId !== "string") {
      setStatus(error?.message ?? "Could not create organization.");
      return;
    }
    await loadOrganizations();
    await loadData(organizationId);
    setOrgName("");
    setStatus("Organization created.");
  }

  async function integrationAction(provider: "twilio" | "gemini", action: "connect" | "verify" | "disconnect") {
    setStatus("");
    if (!organizationId) {
      setStatus("Select or create an organization.");
      return;
    }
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
    const payload = await response.json();
    setStatus(payload.error ?? payload.status ?? "Integration updated.");
  }

  async function triggerCall() {
    setStatus("");
    if (!organizationId || !leadId || !fromPhoneNumber || !idempotencyKey) {
      setStatus("Organization, lead, source phone, and idempotency key are required.");
      return;
    }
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
        language: "en-US",
      }),
    });
    const payload = await response.json();
    setStatus(payload.error ?? `Call status: ${payload.status}`);
    if (organizationId) await loadData(organizationId);
  }

  async function signOut() {
    await supabase.auth.signOut();
    window.location.assign("/");
  }

  return (
    <AppShell
      organizationName={organizations.find((item) => item.id === organizationId)?.name ?? orgName}
      organizationIsDemo={organizations.find((item) => item.id === organizationId)?.is_demo ?? false}
      pageTitle="Command Center"
      onSignOut={signOut}
    >
      {loading ? (
        <LoadingState label="Loading workspace" />
      ) : (
        <>
      <Panel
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
        <Button onClick={createOrganization}>Create organization</Button>
      </Panel>

      {status && <p className="status-message" role="status">{status}</p>}

      <div className="integration-grid">
        <Panel eyebrow="Communication" title="Twilio integration">
          <label>Account SID<input value={twilio.accountSid} onChange={(event) => setTwilio({ ...twilio, accountSid: event.target.value })} /></label>
          <label>API Key SID<input value={twilio.apiKeySid} onChange={(event) => setTwilio({ ...twilio, apiKeySid: event.target.value })} /></label>
          <label>API Key Secret<input type="password" value={twilio.apiKeySecret} onChange={(event) => setTwilio({ ...twilio, apiKeySecret: event.target.value })} /></label>
          <label>Webhook signing secret<input type="password" value={twilio.webhookSigningSecret} onChange={(event) => setTwilio({ ...twilio, webhookSigningSecret: event.target.value })} /></label>
          <label>Mode<select value={twilio.mode} onChange={(event) => setTwilio({ ...twilio, mode: event.target.value })}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="button-row">
            <Button onClick={() => integrationAction("twilio", "connect")}>Connect</Button>
            <Button variant="secondary" onClick={() => integrationAction("twilio", "verify")}>Verify</Button>
            <Button variant="ghost" onClick={() => integrationAction("twilio", "disconnect")}>Disconnect</Button>
          </div>
        </Panel>

        <Panel eyebrow="Intelligence" title="Gemini integration">
          <label>Gemini API key<input type="password" value={geminiKey} onChange={(event) => setGeminiKey(event.target.value)} /></label>
          <label>Mode<select value={geminiMode} onChange={(event) => setGeminiMode(event.target.value)}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="button-row">
            <Button onClick={() => integrationAction("gemini", "connect")}>Connect</Button>
            <Button variant="secondary" onClick={() => integrationAction("gemini", "verify")}>Verify</Button>
            <Button variant="ghost" onClick={() => integrationAction("gemini", "disconnect")}>Disconnect</Button>
          </div>
        </Panel>
      </div>

      <Panel eyebrow="Action" title="Trigger outbound call">
        <div className="form-grid">
          <label>Lead ID<input value={leadId} onChange={(event) => setLeadId(event.target.value)} /></label>
          <label>From phone number<input value={fromPhoneNumber} onChange={(event) => setFromPhoneNumber(event.target.value)} placeholder="+420..." /></label>
          <label>Idempotency key<input value={idempotencyKey} onChange={(event) => setIdempotencyKey(event.target.value)} /></label>
        </div>
        <Button onClick={triggerCall}>Request call</Button>
      </Panel>

      <Panel eyebrow="Records" title="Leads">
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
              <td>{lead.status}</td>
              <td>{lead.consent_status}</td>
            </tr>
          ))}</tbody>
        </table>
        </div>
        )}
      </Panel>

      <Panel eyebrow="History" title="Calls">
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
      </Panel>
        </>
      )}
    </AppShell>
  );
}
