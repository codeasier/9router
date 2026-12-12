import { NextResponse } from "next/server";
import { isManagementAuthenticated } from "@/dashboardGuard.js";
import { pingModelByKind } from "./ping";

// POST /api/models/test - Ping a single model via internal completions or embeddings
export async function POST(request) {
  if (!(await isManagementAuthenticated(request))) {
    return NextResponse.json({ error: "Management authentication required" }, { status: 401 });
  }
  try {
    const { model, kind } = await request.json();
    if (!model) return NextResponse.json({ error: "Model required" }, { status: 400 });
    const result = await pingModelByKind(model, kind || "llm");
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
