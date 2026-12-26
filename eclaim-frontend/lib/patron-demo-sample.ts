import { ACTIVE_NETWORK } from "@/lib/network"

export const PATRON_DEMO_SAMPLE = {
  providerId: "FID-PATRON-DEMO-001",
  providerName: "Patron Demo Hospital",
  patientId: "CR-PATRON-DEMO-001",
  schemeCode: "CAT-PATRON-DEMO-001",
  date: "2026-12-26",
}

export const usePatronDemoSamples =
  ACTIVE_NETWORK.chainId === 99999 && process.env.NEXT_PUBLIC_PATRON_DEMO_ENABLED === "true"
