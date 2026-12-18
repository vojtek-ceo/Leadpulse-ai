"use client";

import { useEffect, useState } from "react";
import { createSupabaseBrowser } from "@/lib/supabase/browser";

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
      else loadOrganizations();
    });
  }, []);

  async function createOrganization() {
    setStatus("");
    if (!orgName.trim()) {
      setStatus("Organization name is required.");
      return;
    }
    const organizationId = crypto.randomUUID();
    const { error } = await supabase
      .from("organizations")
      .insert({
        id: organizationId,
        name: orgName.trim(),
        slug: orgName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
        industry: "Custom",
        default_language: "en-US",
        timezone: "UTC",
        is_demo: false,
      });
    if (error) {
      setStatus(error?.message ?? "Could not create organization.");
      return;
    }
    const user = await supabase.auth.getUser();
    if (!user.data.user) {
      setStatus("Authentication expired.");
      return;
    }
    const membership = await supabase
      .from("organization_members")
      .insert({ organization_id: organizationId, user_id: user.data.user.id, role: "owner" });
    if (membership.error) {
      setStatus(membership.error.message);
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
    <main>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1>Leadpulse Dashboard</h1>
        <button className="secondary" onClick={signOut}>Sign out</button>
      </div>

      <section className="card">
        <h2>Organization</h2>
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
        <button onClick={createOrganization}>Create organization</button>
      </section>

      {status && <p className="status">{status}</p>}

      <div className="grid">
        <section className="card">
          <h2>Twilio integration</h2>
          <label>Account SID<input value={twilio.accountSid} onChange={(event) => setTwilio({ ...twilio, accountSid: event.target.value })} /></label>
          <label>API Key SID<input value={twilio.apiKeySid} onChange={(event) => setTwilio({ ...twilio, apiKeySid: event.target.value })} /></label>
          <label>API Key Secret<input type="password" value={twilio.apiKeySecret} onChange={(event) => setTwilio({ ...twilio, apiKeySecret: event.target.value })} /></label>
          <label>Webhook signing secret<input type="password" value={twilio.webhookSigningSecret} onChange={(event) => setTwilio({ ...twilio, webhookSigningSecret: event.target.value })} /></label>
          <label>Mode<select value={twilio.mode} onChange={(event) => setTwilio({ ...twilio, mode: event.target.value })}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="grid">
            <button onClick={() => integrationAction("twilio", "connect")}>Connect</button>
            <button className="secondary" onClick={() => integrationAction("twilio", "verify")}>Verify</button>
            <button className="secondary" onClick={() => integrationAction("twilio", "disconnect")}>Disconnect</button>
          </div>
        </section>

        <section className="card">
          <h2>Gemini integration</h2>
          <label>Gemini API key<input type="password" value={geminiKey} onChange={(event) => setGeminiKey(event.target.value)} /></label>
          <label>Mode<select value={geminiMode} onChange={(event) => setGeminiMode(event.target.value)}><option value="production">Production</option><option value="demo">Demo</option></select></label>
          <div className="grid">
            <button onClick={() => integrationAction("gemini", "connect")}>Connect</button>
            <button className="secondary" onClick={() => integrationAction("gemini", "verify")}>Verify</button>
            <button className="secondary" onClick={() => integrationAction("gemini", "disconnect")}>Disconnect</button>
          </div>
        </section>
      </div>

      <section className="card">
        <h2>Trigger outbound call</h2>
        <div className="grid">
          <label>Lead ID<input value={leadId} onChange={(event) => setLeadId(event.target.value)} /></label>
          <label>From phone number<input value={fromPhoneNumber} onChange={(event) => setFromPhoneNumber(event.target.value)} placeholder="+420..." /></label>
          <label>Idempotency key<input value={idempotencyKey} onChange={(event) => setIdempotencyKey(event.target.value)} /></label>
        </div>
        <button onClick={triggerCall}>Request call</button>
      </section>

      <section className="card">
        <h2>Leads</h2>
        <table className="table">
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
      </section>

      <section className="card">
        <h2>Calls</h2>
        <table className="table">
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
      </section>
    </main>
  );
}
