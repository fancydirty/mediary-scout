import type { NextRequest } from "next/server";
import { manageAccess } from "../../../lib/remote-management";

export async function GET(req: NextRequest) { return manageAccess(req, false, "opentunnel"); }
export async function POST(req: NextRequest) { return manageAccess(req, true, "opentunnel"); }
