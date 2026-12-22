import { NextRequest, NextResponse } from "next/server";
import { requireInstitutionRequest } from "@/lib/institution-auth";

export type InstitutionRole = "owner" | "admin" | "viewer";

export interface InstitutionMembership {
  institutionId: string;
  userId: string;
  role: InstitutionRole;
}

export interface InstitutionRequestContext {
  membership: InstitutionMembership;
}

const WRITE_ROLES: InstitutionRole[] = ["owner", "admin"];

export function hasWriteRole(role: InstitutionRole): boolean {
  return WRITE_ROLES.includes(role);
}

export async function requireInstitutionWriteRole(
  req: NextRequest
): Promise<InstitutionRequestContext | NextResponse> {
  const authResult = await requireInstitutionRequest(req);
  if (authResult instanceof NextResponse) {
    return authResult;
  }

  const membership = authResult.membership as InstitutionMembership | undefined;
  if (!membership || !hasWriteRole(membership.role)) {
    return NextResponse.json(
      { error: "Forbidden: owner or admin role required" },
      { status: 403 }
    );
  }

  return { membership };
}
