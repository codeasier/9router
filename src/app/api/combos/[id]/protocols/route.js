import { NextResponse } from "next/server";
import { getCombos, getProviderConnections, getSettings } from "@/lib/localDb";
import { getModelInfo } from "@/sse/services/model.js";
import { comboProtocols, protocolFields } from "@/sse/services/modelProtocols.js";

export const dynamic = "force-dynamic";

// Automatic protocol derivation for the Combo properties dialog. Stored
// overrides are intentionally ignored so the UI can show the "Auto" value.
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const combos = await getCombos();
    const combo = combos.find((entry) => entry.id === id);
    if (!combo) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }
    const combosByName = new Map(
      combos.filter((entry) => typeof entry?.name === "string").map((entry) => [entry.name, entry])
    );
    const [settings, connections] = await Promise.all([getSettings(), getProviderConnections()]);
    const protocols = await comboProtocols(combo, combosByName, getModelInfo, settings, connections);
    return NextResponse.json(protocolFields(protocols));
  } catch (error) {
    console.log("Error deriving combo protocols:", error);
    return NextResponse.json({});
  }
}
