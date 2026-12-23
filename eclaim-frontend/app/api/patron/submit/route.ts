import { timingSafeEqual } from "node:crypto"

export const runtime = "nodejs"

const endpoint = "http://127.0.0.1:8001/api/public/eclaim-contract"

export async function POST(request: Request) {
  const operatorCode = process.env.PATRON_DEMO_OPERATOR_CODE?.trim()
  const apiKey = process.env.ECLAIM_SERVER_API_KEY?.trim()
  const sponsorshipKey = process.env.PATRON_CLAIMS_SUBMIT_KEY?.trim()
  if (!operatorCode || !apiKey || !sponsorshipKey) {
    return Response.json({ message: "Patron demo is not configured." }, { status: 503 })
  }

  const expected = Buffer.from(operatorCode)
  const supplied = Buffer.from(request.headers.get("x-patron-operator-code") || "")
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return Response.json({ message: "Invalid Patron demo operator code." }, { status: 401 })
  }

  const bundle = await request.json().catch(() => null)
  if (bundle?.resourceType !== "Bundle") {
    return Response.json({ message: "A FHIR Bundle is required." }, { status: 400 })
  }

  const headers = { "Content-Type": "application/json", "X-API-Key": apiKey }
  try {
    const info = await fetch(`${endpoint}/info`, {
      headers, cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
    const config = info.ok ? await info.json() : null
    if (config?.chainId !== 99999 || config?.patronClaimsEnabled !== true) {
      return Response.json({ message: "Patron must be enabled on the ADI Testnet backend." }, { status: 503 })
    }
  } catch {
    return Response.json({ message: "Could not verify the ADI Testnet backend." }, { status: 502 })
  }

  try {
    const response = await fetch(`${endpoint}/submit`, {
      method: "POST",
      headers: { ...headers, "X-Eclaim-Sponsorship-Key": sponsorshipKey },
      body: JSON.stringify(bundle),
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    })
    const data = await response.json().catch(() => null)
    if (!data) throw new Error("Invalid upstream response")
    return Response.json(data, { status: response.status, headers: { "Cache-Control": "no-store" } })
  } catch {
    return Response.json({
      message: "Submission outcome is unknown. Check the existing claim ID before retrying.",
    }, { status: 504 })
  }
}
