# Sponsored registry registration

The existing **Register on Chain** buttons on the Provider, Citizen, Clinician and Insurer pages use Patron when enabled. MetaMask is not needed in that mode. The backend builds and simulates the registration call, then checks for the expected registration event before returning the transaction and sponsored gas cost. The existing IDA step runs separately and is not sponsored by this path.

This is an opt-in ADI Testnet demo. If the demo is reachable publicly, visitors can create registry records and use the sponsorship allowance. Use synthetic data, restrict access to the demo at the reverse proxy if appropriate, and leave the flags off in production.

Backend `.env` (in addition to existing Patron API, delegate, and ADI Testnet RPC settings):

```dotenv
CHAIN_ID=99999
PATRON_CHAIN_ID=99999
PATRON_REGISTRIES_ENABLED=true
PATRON_REGISTRY_SIGNER_PRIVATE_KEY=<testnet-only registry owner key, with 0x prefix>
PATRON_REGISTRY_SUBMIT_KEY=<new server-only random secret>
```

Set `PROVIDER_REGISTRY_ADDRESS`, `CITIZEN_REGISTRY_ADDRESS`, `CLINICIAN_REGISTRY_ADDRESS`, and `INSURER_REGISTRY_ADDRESS` to the ADI Testnet deployments. The signer must own each configured registry. A ClaimRegistry submitter is not automatically a registry owner. Do not use a signer that controls production contracts or assets. Patron must permit the four targets and their registration methods (`registerProvider` or `register`).

Frontend `.env`:

```dotenv
NEXT_PUBLIC_PATRON_REGISTRIES_ENABLED=true
ECLAIM_SERVER_API_KEY=<key accepted by the backend>
PATRON_REGISTRY_SUBMIT_KEY=<same secret as on the backend>
```

Only the feature flag is public. Keep the signing key on the backend. The frontend server proxies to the backend on `127.0.0.1:8001`; restart the backend and rebuild/restart the frontend after enabling. When disabled, the existing wallet registration path remains available. If a sponsored registration times out, look up the ID before retrying.
