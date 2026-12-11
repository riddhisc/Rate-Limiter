import { NextResponse, type NextRequest } from "next/server";
import { createGate } from "@riddhisc/gatekeeper-sdk";
import { gatekeeper } from "@/lib/gatekeeper";

const gate = createGate(gatekeeper);

export async function middleware(req: NextRequest) {
  const g = await gate(req);
  if (g.response !== null) return g.response;
  return NextResponse.next({ headers: g.headers });
}

export const config = { matcher: ["/api/public/:path*"] };
