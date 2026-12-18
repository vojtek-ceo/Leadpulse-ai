import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ provider: string; action: string }> },
) {
  const { provider, action } = await context.params;
  if (!["twilio", "gemini"].includes(provider) ||
      !["connect", "verify", "disconnect"].includes(action)) {
    return NextResponse.json({ error: "Invalid integration action" }, { status: 400 });
  }

  const supabase = await createSupabaseServer();
  const { data: sessionData, error: sessionError } =
    await supabase.auth.getSession();
  if (sessionError || !sessionData.session) {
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
  const response = await fetch(
    `${voiceUrl}/api/integrations/${provider}/${action}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionData.session.access_token}`,
        "x-organization-id": organizationId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    },
  );
  const payload = await response.json().catch(() => ({ error: "Voice server returned no JSON" }));
  return NextResponse.json(payload, { status: response.status });
}
