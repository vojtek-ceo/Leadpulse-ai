import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const organizationId = request.headers.get("x-organization-id");
  if (!organizationId) {
    return NextResponse.json({ error: "Organization required" }, { status: 400 });
  }
  const voiceUrl = process.env.VOICE_SERVER_URL?.replace(/\/$/, "");
  if (!voiceUrl) {
    return NextResponse.json({ error: "Voice server is not configured" }, { status: 500 });
  }
  const body = await request.json().catch(() => ({}));
  const response = await fetch(`${voiceUrl}/api/demo/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${data.session.access_token}`,
      "x-organization-id": organizationId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => ({ error: "Demo engine returned no JSON" }));
  return NextResponse.json(payload, { status: response.status });
}
