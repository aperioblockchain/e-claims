/** Full institutional QA MIS bundle (diagnosis, attachments, dual coverage, invoice extensions). */
import { randomUuid } from "@/lib/utils"
import type { PATRON_DEMO_SAMPLE } from "@/lib/patron-demo-sample"

export function buildFullQaMisSample(
  use: "claim" | "preauthorization",
  demo?: typeof PATRON_DEMO_SAMPLE,
): string {
  const bundleId = randomUuid()
  const claimId = randomUuid()
  const patientId = demo?.patientId ?? "CR3248022528592-4"
  const providerId = demo?.providerId ?? "FID-35-108719-7"
  const patientUrl = `https://qa-mis.apeiro-digital.com/fhir/Patient/${patientId}`
  const providerUrl = `https://qa-mis.apeiro-digital.com/fhir/Organization/${providerId}`
  const coverageUrl = `https://qa-mis.apeiro-digital.com/fhir/Coverage/${patientId}`
  const schemeCode = demo?.schemeCode ?? "CAT-SHA-001"
  const schemeName = demo ? "Patron Demo Scheme" : "SOCIAL HEALTH AUTHORITY"

  const bundle = {
    meta: {
      profile: [
        "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/bundle|1.0.0",
      ],
    },
    timestamp: demo ? `${demo.date}T00:00:00Z` : "2024-12-12T05:52:24Z",
    type: "message",
    resourceType: "Bundle",
    id: bundleId,
    entry: [
      {
        fullUrl: `${coverageUrl}-sha-coverage`,
        resource: {
          id: `${patientId}-sha-coverage`,
          extension: [
            {
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/schemeCategoryCode",
              valueString: schemeCode,
            },
            {
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/schemeCategoryName",
              valueString: schemeName,
            },
          ],
          identifier: [
            { use: "official", value: `${patientId}-sha-coverage` },
          ],
          status: "active",
          beneficiary: {
            reference: patientUrl,
            type: "Patient",
          },
          resourceType: "Coverage",
        },
      },
      {
        fullUrl: `${coverageUrl}-pmf-coverage`,
        resource: {
          id: `${patientId}-pmf-coverage`,
          extension: [
            {
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/schemeCategoryCode",
              valueString: schemeCode,
            },
            {
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/schemeCategoryName",
              valueString: schemeName,
            },
          ],
          identifier: [
            { use: "official", value: `${patientId}-pmf-coverage` },
          ],
          status: "active",
          beneficiary: {
            reference: patientUrl,
            type: "Patient",
          },
          resourceType: "Coverage",
        },
      },
      {
        fullUrl: providerUrl,
        resource: {
          identifier: [
            {
              use: "official",
              system: "https://qa-mis.apeiro-digital.com/fhir/license/provider-license",
              value: "PR-FHIR",
            },
          ],
          active: true,
          type: [
            {
              coding: [
                {
                  system: "https://qa-mis.apeiro-digital.com/fhir/terminology/CodeSystem/organization-type",
                  code: "prov",
                },
              ],
            },
          ],
          resourceType: "Organization",
          id: providerId,
          meta: {
            profile: [
              "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/provider-organization|1.0.0",
            ],
          },
          name: demo?.providerName ?? "ST. LEONARDS HOSPITAL",
          extension: [
            {
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/facility-level",
              valueCodeableConcept: {
                coding: [
                  {
                    system: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/facility-level",
                    code: "LEVEL 4",
                    display: "LEVEL 4",
                  },
                ],
              },
            },
          ],
        },
      },
      {
        fullUrl: patientUrl,
        resource: demo ? { resourceType: "Patient", id: patientId } : {
          gender: "female",
          birthDate: "1994-05-09",
          resourceType: "Patient",
          id: patientId,
          meta: {
            profile: [
              "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/patient|1.0.0",
            ],
          },
          identifier: [
            {
              use: "official",
              system: "https://qa-mis.apeiro-digital.com/fhir/identifier/shanumber",
              value: patientId,
            },
            {
              value: "254725347404",
              use: "official",
              system: "https://qa-mis.apeiro-digital.com/fhir/identifier/phonenumber",
            },
            {
              use: "official",
              system: "https://qa-mis.apeiro-digital.com/fhir/identifier/nationalid",
              value: "30360528",
            },
            {
              system: "https://qa-mis.apeiro-digital.com/fhir/identifier/other",
              value: "30360528",
              use: "official",
            },
          ],
          name: [
            {
              text: "UASIN GISHU",
              family: "CHEPNGENO",
              given: ["CYNTHIA", "KOECH"],
            },
          ],
        },
      },
      {
        fullUrl: `https://qa-mis.apeiro-digital.com/fhir/Claim/${claimId}`,
        resource: {
          created: demo?.date ?? "2024-12-03",
          provider: {
            reference: providerUrl,
          },
          id: claimId,
          status: "active",
          priority: {
            coding: [
              {
                system: "http://terminology.hl7.org/CodeSystem/processpriority",
                code: "normal",
              },
            ],
          },
          total: { value: 11000, currency: "KES" },
          resourceType: "Claim",
          subType: {
            coding: [
              {
                system: "http://terminology.hl7.org/CodeSystem/ex-claimsubtype",
                code: "ip",
              },
            ],
          },
          patient: {
            reference: patientUrl,
          },
          insurance: [
            {
              coverage: {
                reference: `${coverageUrl}-sha-coverage`,
              },
              focal: true,
              sequence: 1,
            },
            {
              coverage: {
                reference: `${coverageUrl}-pmf-coverage`,
              },
              focal: true,
              sequence: 2,
            },
          ],
          billablePeriod: {
            start: demo?.date ?? "2026-03-27T03:59:22+03:00",
            end: demo?.date ?? "2026-03-29T17:00:47+03:00",
          },
          diagnosis: [
            {
              sequence: 1,
              diagnosisCodeableConcept: {
                coding: [
                  {
                    code: "BC00",
                    display: "Multiple valve disease",
                    system: "https://qa-mis.apeiro-digital.com/fhir/terminology/CodeSystem/icd-10",
                  },
                ],
              },
            },
          ],
          extension: [
            {
              extension: [
                {
                  url: "invoiceNumber",
                  valueString: "Provider Invoice Number: ICO0061326",
                },
                { valueDate: demo?.date ?? "2026-03-26", url: "invoiceDate" },
                {
                  url: "invoiceAmount",
                  valueMoney: { value: 2111, currency: "KES" },
                },
                {
                  url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/extension-patient-share",
                  valueMoney: { value: 0, currency: "KES" },
                },
                {
                  url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/extension-patientInvoiceIdentifier",
                  valueIdentifier: {
                    system: "https://qa-mis.apeiro-digital.com/fhir/identifier/patientInvoice",
                    value: "E2YQM6KQKB",
                  },
                },
              ],
              url: "https://qa-mis.apeiro-digital.com/fhir/StructureDefinition/extension-patientInvoice",
            },
          ],
          identifier: [
            {
              system: "https://qa-mis.apeiro-digital.com/fhir/claim",
              value: claimId,
            },
          ],
          type: {
            coding: [
              {
                system: "http://terminology.hl7.org/CodeSystem/claim-type",
                code: "institutional",
              },
            ],
          },
          supportingInfo: demo ? [{
            sequence: 1,
            category: { coding: [{ code: "attachment", display: "Attachment" }] },
            valueAttachment: { contentType: "text/plain", data: "RGVtbyBvbmx5Lg==", title: "Demo attachment" },
          }] : [
            {
              sequence: 1,
              category: {
                coding: [
                  {
                    system: "http://terminology.hl7.org/CodeSystem/claiminformationcategory",
                    code: "attachment",
                    display: "Attachment",
                  },
                ],
              },
              valueAttachment: {
                extension: [
                  {
                    url: "https://fhir.sha.go.ke/fhir/CodeSystem/attachment-type",
                    valueCodeableConcept: {
                      coding: [
                        {
                          system: "https://fhir.sha.go.ke/fhir/CodeSystem/attachment-type",
                          code: "birth-notification",
                          display: "Birth Notification",
                        },
                      ],
                    },
                  },
                ],
                contentType: "application/pdf",
                language: "en",
                url: "https://api-edi.provider.sha.go.ke/media/edi/2026/03/10/6643ea94-9e74-4ec5-aa90-4663327db7f5_9f06076e-ee07-404c-8f1f-e0f9cba332a2_cc89e18e5af0676515523d4ab02a2ba3dbe3ff6889f9f7ffcb19b748141dc7c0.PDF",
                size: 149013,
                title: "notification - christine  notification.pdf",
                creation: "2026-03-10T16:11:10+03:00",
              },
            },
          ],
          use,
          item: [
            {
              productOrService: {
                coding: [
                  {
                    system: "https://qa-mis.apeiro-digital.com/fhir/CodeSystem/intervention-codes",
                    code: "PMF-12-001",
                    display: "pellative care",
                  },
                ],
              },
              servicedPeriod: { start: demo?.date ?? "2026-03-27", end: demo?.date ?? "2026-03-29" },
              quantity: { value: 1 },
              unitPrice: { value: 11000, currency: "KES" },
              factor: 1,
              net: { value: 11000, currency: "KES" },
              sequence: 1,
            },
          ],
        },
      },
    ],
  }

  return JSON.stringify(bundle, null, 2)
}
