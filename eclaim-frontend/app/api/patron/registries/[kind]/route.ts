export const runtime = "nodejs"

const registries = new Set(["provider", "citizen", "clinician", "insurer"])

export async function POST(request: Request, context: { params: Promise<{ kind: string }> }) {
  if (process.env.NEXT_PUBLIC_PATRON_REGISTRIES_ENABLED !== "true") {
    return Response.json({ message: "Patron registry registration is disabled." }, { status: 503 })
  }
  const { kind } = await context.params
  if (!registries.has(kind)) return Response.json({ message: "Unknown registry." }, { status: 404 })

  const apiKey = process.env.ECLAIM_SERVER_API_KEY?.trim()
  const sponsorshipKey = process.env.PATRON_REGISTRY_SUBMIT_KEY?.trim()
  if (!apiKey || !sponsorshipKey) {
    return Response.json({ message: "Patron registry registration is not configured." }, { status: 503 })
  }

  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return Response.json({ message: "Use application/json for registration." }, { status: 415 })
  }
  const registration = await request.json().catch(() => null)
  if (!registration || typeof registration !== "object" || Array.isArray(registration)) {
    return Response.json({ message: "A registry registration object is required." }, { status: 400 })
  }
  try {
    const response = await fetch(`http://127.0.0.1:8001/api/public/patron/registries/${kind}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey, "X-Eclaim-Sponsorship-Key": sponsorshipKey },
      body: JSON.stringify(registration),
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    })
    const data = await response.json()
    return Response.json(data, { status: response.status, headers: { "Cache-Control": "no-store" } })
  } catch {
    return Response.json({
      message: "Registration outcome is unknown. Look up the registry ID before retrying.",
    }, { status: 504 })
  }
}
