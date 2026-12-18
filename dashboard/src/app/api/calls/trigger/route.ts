import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer();
  const { data: sessionData, error: sessionError } =
    await supabase.auth.getSession();
  if (sessionError || !sessionData.session) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const organizationId = request.headers.get("x-organization-id");
  const idempotencyKey = request.headers.get("idempotency-key");
  if (!organizationId || !idempotencyKey) {
    return NextResponse.json(
      { error: "Organization and Idempotency-Key are required" },
      { status: 400 },
    );
  }
  const voiceUrl = process.env.VOICE_SERVER_URL?.replace(/\/$/, "");
  if (!voiceUrl) {
    return NextResponse.json({ error: "Voice server is not configured" }, { status: 500 });
  }

  const body = await request.json();
  const response = await fetch(`${voiceUrl}/api/leads/trigger-call`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${sessionData.session.access_token}`,
      "x-organization-id": organizationId,
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => ({ error: "Voice server returned no JSON" }));
  return NextResponse.json(payload, { status: response.status });
}
