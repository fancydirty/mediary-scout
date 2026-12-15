import type { NextRequest } from "next/server";
import { manageAccess } from "../../../lib/remote-management";

export async function GET(req: NextRequest) { return manageAccess(req, false, "tailscale"); }
export async function POST(req: NextRequest) { return manageAccess(req, true, "tailscale"); }
