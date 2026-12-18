import type { Request } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { organizationIdSchema } from "./validators.js";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type ResolvedOrganization = {
  organizationId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  isDemo: boolean;
};

export async function resolveOrganization(
  req: Request,
  config: AppConfig,
  supabase: SupabaseClient,
): Promise<ResolvedOrganization> {
  const authorization = req.header("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    throw new HttpError(401, "Bearer authorization required");
  }
  const accessToken = authorization.slice("Bearer ".length).trim();
  if (!accessToken) throw new HttpError(401, "Bearer authorization required");

  const { data: authData, error: authError } =
    await supabase.auth.getUser(accessToken);
  if (authError || !authData.user) {
    throw new HttpError(401, "Invalid or expired session");
  }
  const userSupabase = createClient(
    config.SUPABASE_URL,
    config.SUPABASE_ANON_KEY,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    },
  );

  let organizationId =
    req.header("x-organization-id") ||
    (typeof req.query.organizationId === "string" ? req.query.organizationId : "");

  if (!organizationId) {
    if (config.APP_ENV === "demo" && config.ALLOW_DEMO_ORG_FALLBACK === "true") {
      const { data: fallbackMember, error: fallbackError } = await userSupabase
        .from("organization_members")
        .select("organization_id, role")
        .eq("user_id", authData.user.id)
        .limit(1)
        .single();
      if (fallbackError || !fallbackMember) {
        throw new HttpError(403, "No organization membership available");
      }
      organizationId = fallbackMember.organization_id;
    } else {
      throw new HttpError(400, "x-organization-id is required");
    }
  }

  const parsedId = organizationIdSchema.safeParse(organizationId);
  if (!parsedId.success) throw new HttpError(400, "Invalid organization identifier");

  const { data: member, error: memberError } = await userSupabase
    .from("organization_members")
    .select("role")
    .eq("organization_id", parsedId.data)
    .eq("user_id", authData.user.id)
    .maybeSingle();
  if (memberError) throw new HttpError(500, "Could not verify organization membership");
  if (!member) throw new HttpError(403, "Not a member of this organization");

  const { data: organization, error: organizationError } = await userSupabase
    .from("organizations")
    .select("is_demo")
    .eq("id", parsedId.data)
    .maybeSingle();
  if (organizationError) throw new HttpError(500, "Could not resolve organization");
  if (!organization) throw new HttpError(404, "Organization not found");

  if (config.APP_ENV === "production" && organization.is_demo) {
    throw new HttpError(403, "Demo organizations are disabled in production");
  }
  if (config.APP_ENV !== "production" && organization.is_demo &&
      config.ALLOW_DEMO_ORG_FALLBACK !== "true") {
    throw new HttpError(403, "Demo organization fallback is disabled");
  }

  return {
    organizationId: parsedId.data,
    userId: authData.user.id,
    role: member.role as "owner" | "admin" | "member",
    isDemo: organization.is_demo,
  };
}
