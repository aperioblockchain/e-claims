import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ethers } from 'ethers';
import * as ABI from './CLAIM_REGISTRY.json';
import * as ABI_V1 from './CLAIM_REGISTRY_V1.json';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildClaimStruct,
  parseFhirBundle,
  RecordUse,
} from './fhir-bundle.parser';
import { txHashFromReceipt } from './tx-receipt.util';
import { ProviderRegistryService } from './provider-registry.service';
import { VerifiableRegistryService } from './verifiable-registry.service';
import { getActiveChain } from './chain-config';
import { logChainTransaction } from './tx-audit-log';
import { extendChainWriteLock, withChainWriteLock } from './chain-write-lock';
import { RegistryEnsureService } from './registry-ensure.service';
import { assertPatronSubmitKey, patronClaimConfig, patronEnabled, submitPatronClaim } from './patron-claim-submit';

const META_FILE = path.join(process.cwd(), 'claim-meta.json');
const CLAIM_NUMBERS_FILE = path.join(process.cwd(), 'claim-numbers-index.json');

const ACTIVE_CHAIN = getActiveChain();
const CONTRACT_ADDRESS =
  process.env.CLAIM_REGISTRY_ADDRESS ||
  '0x9a6b73f558Bad360a3251C220D383A0f641a58Bc';
const LEGACY_CONTRACT_ADDRESS = process.env.CLAIM_REGISTRY_V1_ADDRESS || '';
const RPC_URL = ACTIVE_CHAIN.rpcUrl;

const STATUS_MAP: Record<number, string> = {
  0: 'unknown',
  1: 'approved',
  2: 'rejected',
  3: 'declined',
  4: 'sent-back',
  5: 'sent-for-payment-processing',
  6: 'medical-review',
};

const ZERO_HASH = '0x' + '00'.repeat(32);

function h(s: string): string {
  if (!s) return ZERO_HASH;
  return ethers.keccak256(ethers.toUtf8Bytes(s));
}

/** Known plaintexts reversible from on-chain hashes (raw IDs are never stored on-chain). */
const KNOWN_LABELS: string[] = [
  'claim',
  'preauthorization',
  'institutional',
  'FID-35-108719-7',
  'CR3248022528592-4',
  'CAT-SHA-001',
  'CMP-DEMO-001',
  'PMF-12-001',
  'PMF-08-010',
  'PMF-15-002',
  'PMF-20-001',
  'PMF-11-003',
  'PMF-09-004',
  'PMF-14-007',
  'PMF-18-001',
  'PMF-07-002',
  'PMF-22-005',
  'LEVEL 2',
  'LEVEL 3',
  'LEVEL 4',
  'LEVEL 5',
  'LEVEL 6',
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25].flatMap(
    (i) => {
      const p = String(i).padStart(3, '0');
      return [`FID-SCALE-${p}`, `CR-SCALE-${p}`, `CAT-SCALE-${p}`, `CMP-SCALE-${p}`];
    },
  ),
];

const HASH_TO_LABEL = new Map<string, string>(
  KNOWN_LABELS.map((label) => [h(label).toLowerCase(), label]),
);

function shortHash(hash: string | undefined, head = 10, tail = 8): string {
  if (!hash || hash === ZERO_HASH) return '—';
  const s = String(hash);
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

function labelFromHash(hash: string | undefined): string {
  if (!hash || hash === ZERO_HASH) return '—';
  return HASH_TO_LABEL.get(String(hash).toLowerCase()) || shortHash(String(hash));
}

function recordUseFromHash(hash: string | undefined): RecordUse | '—' {
  if (!hash || hash === ZERO_HASH) return '—';
  const label = HASH_TO_LABEL.get(String(hash).toLowerCase());
  if (label === 'claim' || label === 'preauthorization') return label;
  return '—';
}

export interface ClaimMeta {
  source?: 'fhir' | 'demo';
  claimId: string;
  recordUse: RecordUse;
  claimType: string;
  fid: string;
  claimedTotal: string;
  creationDate: string;
  crId?: string;
  schemeCode?: string;
  facilityLevel?: string;
  interventionCode?: string;
  bundleId?: string;
  ipsClaim?: boolean;
  /** @deprecated legacy demo fields */
  patientName?: string;
  providerName?: string;
  shaCode?: string;
}

@Injectable()
export class EclaimContractService implements OnModuleInit {
  private provider: ethers.JsonRpcProvider;
  private contract: ethers.Contract;
  /** Legacy (V1) contract — read-only for old data. Null when not configured. */
  private legacyContract: ethers.Contract | null;
  private metaCache = new Map<number, ClaimMeta>();
  /** Avoid re-scanning ClaimUpserted history on every submit; refreshed once then incremented. */
  private lastClaimNumberCache: bigint | null = null;
  /** Newest-first unique claim numbers from ClaimUpserted; avoids re-scan on every list page. */
  private claimNumbersCache: number[] | null = null;
  private claimNumbersCacheAtMs = 0;
  /** Last chain block included in claimNumbersCache (incremental eth_getLogs). */
  private claimIndexLastBlock = 0;
  private claimIndexSaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Coalesce concurrent rebuilds (warm + first HTTP request). */
  private claimIndexInflight: Promise<number[]> | null = null;
  /** Keep list totals warm; disk + incremental scan make refreshes cheap. */
  private static readonly CLAIM_NUMBERS_TTL_MS = 15 * 60_000;
  /** Apeiro RPC rejects large eth_getLogs ranges — keep chunks small. */
  private static readonly LOG_CHUNK_BLOCKS = 1_500;
  private static readonly LOG_CHUNK_CONCURRENCY = 8;

  constructor(
    private readonly providerRegistry: ProviderRegistryService,
    private readonly verifiableRegistries: VerifiableRegistryService,
    private readonly registryEnsure: RegistryEnsureService,
  ) {
    this.provider = new ethers.JsonRpcProvider(RPC_URL);
    this.contract = new ethers.Contract(CONTRACT_ADDRESS, ABI.abi, this.provider);
    this.legacyContract = LEGACY_CONTRACT_ADDRESS
      ? new ethers.Contract(LEGACY_CONTRACT_ADDRESS, ABI_V1.abi, this.provider)
      : null;
    this.loadMetaFromDisk();
    this.loadClaimNumbersFromDisk();
  }

  onModuleInit() {
    // Warm index in background so the first Claims page is not a full V1+V3 scan.
    setImmediate(() => {
      this.getOrderedClaimNumbers().catch((err) =>
        console.warn(
          `[eclaim] claim index warm failed: ${err?.message || err}`,
        ),
      );
    });
  }

  private loadMetaFromDisk() {
    try {
      if (fs.existsSync(META_FILE)) {
        const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
        for (const [k, v] of Object.entries(raw)) {
          const m = v as Partial<ClaimMeta>;
          this.metaCache.set(Number(k), {
            source: m.source ?? (m.patientName || m.shaCode ? 'demo' : 'fhir'),
            claimId: m.claimId ?? '',
            recordUse: m.recordUse ?? 'claim',
            claimType: m.claimType ?? '',
            fid: m.fid ?? m.providerName ?? '',
            claimedTotal: m.claimedTotal ?? '0',
            creationDate: m.creationDate ?? '',
            crId: m.crId,
            schemeCode: m.schemeCode,
            facilityLevel: m.facilityLevel,
            interventionCode: m.interventionCode,
            bundleId: m.bundleId,
            ipsClaim: m.ipsClaim,
            patientName: m.patientName,
            providerName: m.providerName,
            shaCode: m.shaCode,
          });
        }
      }
    } catch { /* ignore corrupt file */ }
  }

  private saveMetaToDisk() {
    try {
      const obj: Record<string, ClaimMeta> = {};
      for (const [k, v] of this.metaCache) obj[String(k)] = v;
      fs.writeFileSync(META_FILE, JSON.stringify(obj, null, 2));
    } catch { /* ignore write errors */ }
  }

  private loadClaimNumbersFromDisk() {
    try {
      if (!fs.existsSync(CLAIM_NUMBERS_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(CLAIM_NUMBERS_FILE, 'utf8'));
      const ordered = Array.isArray(raw?.ordered)
        ? raw.ordered.map(Number).filter((n: number) => Number.isFinite(n) && n > 0)
        : [];
      const lastBlock = Number(raw?.lastScannedBlock ?? 0);
      if (!ordered.length) return;
      this.claimNumbersCache = ordered;
      this.claimIndexLastBlock = Number.isFinite(lastBlock) ? lastBlock : 0;
      this.claimNumbersCacheAtMs = Date.now();
      let max = 0n;
      for (const n of ordered) {
        const bn = BigInt(n);
        if (bn > max) max = bn;
      }
      this.lastClaimNumberCache = max;
      console.log(
        `[eclaim] ClaimUpserted index loaded from disk: ${ordered.length} claim(s), lastBlock=${this.claimIndexLastBlock}`,
      );
    } catch {
      /* ignore corrupt file */
    }
  }

  private saveClaimNumbersToDiskNow() {
    if (!this.claimNumbersCache) return;
    try {
      fs.writeFileSync(
        CLAIM_NUMBERS_FILE,
        JSON.stringify({
          lastScannedBlock: this.claimIndexLastBlock,
          updatedAt: new Date().toISOString(),
          count: this.claimNumbersCache.length,
          ordered: this.claimNumbersCache,
        }),
      );
    } catch {
      /* ignore */
    }
  }

  /** Debounce disk writes during bulk seed. */
  private scheduleSaveClaimNumbersToDisk() {
    if (this.claimIndexSaveTimer) clearTimeout(this.claimIndexSaveTimer);
    this.claimIndexSaveTimer = setTimeout(() => {
      this.claimIndexSaveTimer = null;
      this.saveClaimNumbersToDiskNow();
    }, 2000);
  }

  cacheClaimMeta(claimNumber: number, meta: ClaimMeta) {
    this.metaCache.set(claimNumber, { ...meta, source: meta.source ?? 'fhir' });
    this.rememberClaimNumber(Number(claimNumber));
    this.saveMetaToDisk();
  }

  private formatUnix(ts: bigint | number | string | undefined): string {
    const n = Number(ts ?? 0);
    if (!n) return '—';
    return new Date(n * 1000).toISOString().slice(0, 10);
  }

  private isDemoMeta(meta?: ClaimMeta): boolean {
    if (!meta) return false;
    if (meta.source === 'demo') return true;
    return !!(meta.patientName || meta.shaCode);
  }

  private isFhirOnChain(claim: any): boolean {
    const flh = claim?.providerLevelHash;
    return !!flh && flh !== ZERO_HASH;
  }

  private isFhirClaim(claimNumber: number, meta?: ClaimMeta, claim?: any): boolean {
    if (this.isDemoMeta(meta)) return false;
    if (meta?.source === 'fhir') return true;
    if (claim && this.isFhirOnChain(claim)) return true;
    if (meta && meta.claimType === 'institutional' && !meta.patientName && !meta.shaCode) {
      return true;
    }
    return false;
  }

  private fhirMetaFromParsed(parsed: ReturnType<typeof parseFhirBundle>): ClaimMeta {
    return {
      source: 'fhir',
      claimId: parsed.claimId,
      recordUse: parsed.recordUse,
      claimType: parsed.claimType,
      fid: parsed.fid,
      claimedTotal: parsed.claimedTotal.toString(),
      creationDate: this.formatUnix(parsed.creationDate),
      crId: parsed.crId,
      schemeCode: parsed.schemeCode,
      facilityLevel: parsed.facilityLevel,
      interventionCode: parsed.interventionCode,
      bundleId: parsed.bundleId,
      ipsClaim: parsed.ipsClaim,
    };
  }

  private ownerAddressCache: string | null = null;
  private legacyOwnerAddressCache: string | null = null;

  private async ownerAddressForReads(): Promise<string> {
    if (this.ownerAddressCache) return this.ownerAddressCache;
    try {
      const key = process.env.OWNER_PRIVATE_KEY;
      if (key) {
        const w = new ethers.Wallet(key.startsWith('0x') ? key : `0x${key}`);
        this.ownerAddressCache = w.address;
        return this.ownerAddressCache;
      }
    } catch { /* fall through */ }
    this.ownerAddressCache = await this.contract.owner();
    return this.ownerAddressCache;
  }

  /** V1 getClaim is onlyOwner — must simulate as on-chain owner, not an authorized submitter. */
  private async legacyOwnerAddressForReads(): Promise<string> {
    if (this.legacyOwnerAddressCache) return this.legacyOwnerAddressCache;
    if (!this.legacyContract) {
      return this.ownerAddressForReads();
    }
    this.legacyOwnerAddressCache = await this.legacyContract.owner();
    return this.legacyOwnerAddressCache;
  }

  private async ownerStaticCall(fn: string, ...args: any[]) {
    const from = await this.ownerAddressForReads();
    return this.contract[fn].staticCall(...args, { from });
  }

  /** Normalize V1 struct field names to match the V3 names used by mapClaimStruct. */
  private normalizeV1Claim(claim: any): any {
    if (claim.providerNameHash !== undefined) return claim; // already V3
    return {
      ...claim,
      claimNumber: claim.claimNumber,
      claimIdHash: claim.claimIdHash,
      claimTypeHash: claim.claimTypeHash,
      providerNameHash: claim.fidHash,
      providerLevelHash: claim.facilityLevelHash,
      bundleIdHash: claim.bundleIdHash,
      shaCodeHash: claim.schemeCodeHash,
      shaPackageCodeHash: claim.bundleContentHash,
      crIdHash: claim.crIdHash,
      claimCodeHash: claim.interventionCodeHash,
      nationalIdHash: claim.nationalIdHash,
      creationDate: claim.creationDate,
      dateFrom: claim.dateFrom,
      dateTo: claim.dateTo,
      claimedTotal: claim.claimedTotal,
      ipsClaim: claim.ipsClaim,
      status: claim.status,
    };
  }

  private mapClaimStruct(claim: any, meta?: ClaimMeta) {
    const claimType =
      meta?.claimType ||
      labelFromHash(claim?.claimTypeHash);
    const recordUse =
      meta?.recordUse || '—';
    return {
      claimNumber: claim.claimNumber.toString(),
      claimId: meta?.claimId?.trim() || shortHash(claim?.claimIdHash),
      claimIdHash: claim?.claimIdHash ? String(claim.claimIdHash) : undefined,
      recordUse,
      claimType: claimType === '—' ? '—' : claimType,
      fid: meta?.fid?.trim() || labelFromHash(claim?.providerNameHash),
      crId: meta?.crId?.trim() || labelFromHash(claim?.crIdHash),
      schemeCode: meta?.schemeCode?.trim() || labelFromHash(claim?.shaCodeHash),
      facilityLevel:
        meta?.facilityLevel?.trim() || labelFromHash(claim?.providerLevelHash),
      interventionCode:
        meta?.interventionCode?.trim() ||
        labelFromHash(claim?.claimCodeHash),
      bundleId: meta?.bundleId?.trim() || shortHash(claim?.bundleIdHash),
      ipsClaim: meta?.ipsClaim ?? claim.ipsClaim ?? false,
      claimedTotal: claim.claimedTotal.toString(),
      dateFrom: this.formatUnix(claim.dateFrom),
      dateTo: this.formatUnix(claim.dateTo),
      creationDate: meta?.creationDate || this.formatUnix(claim.creationDate),
      bundleHash: claim.shaPackageCodeHash,
      status: STATUS_MAP[Number(claim.status)] || 'unknown',
    };
  }

  /** Reuse one Wallet so nonce tracking stays consistent across submits. */
  private cachedSigner: ethers.Wallet | null = null;

  private getSigner() {
    if (this.cachedSigner) return this.cachedSigner;
    const key = process.env.OWNER_PRIVATE_KEY;
    if (!key) {
      throw new BadRequestException('OWNER_PRIVATE_KEY is not configured on the server');
    }
    this.cachedSigner = new ethers.Wallet(
      key.startsWith('0x') ? key : `0x${key}`,
      this.provider,
    );
    return this.cachedSigner;
  }

  private async assertSufficientGas(
    signer: ethers.Wallet,
    contractWithSigner: ethers.Contract,
    claimStruct: ReturnType<typeof buildClaimStruct>,
  ) {
    const address = await signer.getAddress();
    const balance = await this.provider.getBalance(address);
    let gasLimit: bigint;
    try {
      gasLimit = await contractWithSigner.upsertClaim.estimateGas(claimStruct);
      gasLimit = (gasLimit * 120n) / 100n;
    } catch {
      gasLimit = 500_000n;
    }
    const feeData = await this.provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? 552_000_000_000n;
    const required = gasPrice * gasLimit;
    if (balance < required) {
      throw new BadRequestException(
        `Insufficient ADI for gas on ${address}. Balance: ${ethers.formatEther(balance)} ADI, need ~${ethers.formatEther(required)} ADI. Top up the owner wallet on ${ACTIVE_CHAIN.shortName}.`,
      );
    }
  }

  getDeploymentInfo() {
    return this.ownerAddressForReads().then(async (ownerAddress) => {
      const network = await this.provider.getNetwork();
      return {
        network: ACTIVE_CHAIN.name,
        networkKey: ACTIVE_CHAIN.key,
        chainId: Number(network.chainId),
        patronClaimsEnabled: patronEnabled(),
        rpcUrl: RPC_URL,
        explorerUrl: ACTIVE_CHAIN.explorerUrl,
        protocolVersion: ACTIVE_CHAIN.protocolVersion ?? null,
        claimRegistryAddress: CONTRACT_ADDRESS,
        legacyClaimRegistryAddress: LEGACY_CONTRACT_ADDRESS || null,
        providerRegistryAddress:
          process.env.PROVIDER_REGISTRY_ADDRESS ||
          '0x03f6849d7c37aF5E8535FFE6E10d4B6e3F44e8E8',
        citizenRegistryAddress: this.verifiableRegistries.addressFor('citizen'),
        clinicianRegistryAddress: this.verifiableRegistries.addressFor('clinician'),
        insurerRegistryAddress: this.verifiableRegistries.addressFor('insurer'),
        ownerAddress,
        onChainFields: [
          'claimIdHash (keccak256 of Claim.identifier)',
          'bundleIdHash + bundleContentHash (full bundle integrity)',
          'recordUseHash (claim | preauthorization)',
          'fidHash, facilityLevelHash, schemeCodeHash',
          'crIdHash, nationalIdHash (hashed identifiers only)',
          'claimTypeHash, interventionCodeHash',
          'dateFrom, dateTo, claimedTotal, ipsClaim flag',
          'status (uint8 lifecycle code)',
        ],
        offChainFields: [
          'Full FHIR Bundle JSON',
          'Patient name, phone, DOB, demographics',
          'Diagnosis, clinical notes, attachments, invoices',
          'Organization display name and free-text fields',
        ],
      };
    });
  }

  /** ClaimRegistry V3: owner OR authorizedSubmitters. V1 fallback: owner only. */
  private async assertSignerIsAuthorized(signer: ethers.Wallet, keyName = 'OWNER_PRIVATE_KEY') {
    const signerAddress = await signer.getAddress();
    const onChainOwner: string = await this.contract.owner();
    if (onChainOwner.toLowerCase() === signerAddress.toLowerCase()) return;

    // V3 contract has authorizedSubmitters mapping
    try {
      const isSubmitter = await this.contract.authorizedSubmitters(signerAddress);
      if (isSubmitter) return;
    } catch {
      // V1 contract doesn't have authorizedSubmitters — fall through
    }

    throw new BadRequestException(
      `Wallet (${signerAddress}) is not ClaimRegistry owner (${onChainOwner}) and not an authorized submitter. ` +
        `Set ${keyName} to an authorized account, or call addSubmitter(${signerAddress}) on the contract.`,
    );
  }

  private async nextClaimNumber(): Promise<bigint> {
    let max = this.lastClaimNumberCache ?? 0n;
    if (this.lastClaimNumberCache == null) {
      const ordered = await this.getOrderedClaimNumbers(true);
      for (const n of ordered) {
        const bn = BigInt(n);
        if (bn > max) max = bn;
      }
    }
    const candidate = BigInt(Date.now());
    const next = candidate > max ? candidate : max + 1n;
    this.lastClaimNumberCache = next;
    return next;
  }

  private async assertPatronClaimIsNew(signer: ethers.Wallet, claimId: string) {
    try {
      await this.contract.getClaimByClaimIdHash.staticCall(h(claimId), { from: signer.address });
    } catch (error) {
      // A missing record is expected. RPC and authorization failures must stop submission.
      if (ethers.isError(error, 'CALL_EXCEPTION') && error.reason === 'ClaimId not found') return;
      throw error;
    }
    throw new BadRequestException(`Record already anchored for id "${claimId}"`);
  }

  private async nextPatronClaimNumber(signer: ethers.Wallet): Promise<bigint> {
    const now = BigInt(Date.now());
    let number = now > (this.lastClaimNumberCache ?? 0n)
      ? now : this.lastClaimNumberCache! + 1n;
    while (await this.contract.existsClaim.staticCall(number, { from: signer.address })) {
      number++;
    }
    this.lastClaimNumberCache = number;
    return number;
  }

  /** Newest-first unique claim numbers; disk + incremental eth_getLogs (not full rescan every TTL). */
  private async getOrderedClaimNumbers(force = false): Promise<number[]> {
    const fresh =
      this.claimNumbersCache &&
      !force &&
      Date.now() - this.claimNumbersCacheAtMs <
        EclaimContractService.CLAIM_NUMBERS_TTL_MS;
    if (fresh) return this.claimNumbersCache!;

    if (this.claimIndexInflight && !force) {
      return this.claimIndexInflight;
    }

    this.claimIndexInflight = this.refreshOrderedClaimNumbers(force).finally(
      () => {
        this.claimIndexInflight = null;
      },
    );
    return this.claimIndexInflight;
  }

  private async refreshOrderedClaimNumbers(force = false): Promise<number[]> {
    if (!this.claimNumbersCache) {
      this.loadClaimNumbersFromDisk();
    }

    // Re-check TTL after possible disk load / wait
    const fresh =
      this.claimNumbersCache &&
      !force &&
      Date.now() - this.claimNumbersCacheAtMs <
        EclaimContractService.CLAIM_NUMBERS_TTL_MS &&
      this.claimIndexLastBlock > 0;
    if (fresh) return this.claimNumbersCache!;

    const latestBlock = await this.provider.getBlockNumber();

    // Incremental: only scan blocks after last indexed tip.
    if (
      this.claimNumbersCache &&
      this.claimIndexLastBlock > 0 &&
      !force
    ) {
      const from = this.claimIndexLastBlock + 1;
      if (from <= latestBlock) {
        const newEvents = await this.queryClaimUpsertedEventsRange(
          from,
          latestBlock,
        );
        // Chronological order → rememberClaimNumber leaves newest at front.
        for (const e of newEvents) {
          this.rememberClaimNumber(Number(e.args.claimNumber), false);
        }
        console.log(
          `[eclaim] ClaimUpserted index incremental: +${newEvents.length} event(s) blocks ${from}→${latestBlock}, total=${this.claimNumbersCache.length}`,
        );
      }
      this.claimIndexLastBlock = latestBlock;
      this.claimNumbersCacheAtMs = Date.now();
      this.saveClaimNumbersToDiskNow();
      return this.claimNumbersCache!;
    }

    // Full rebuild (cold start / force).
    const events = await this.queryClaimUpsertedEventsRange(0, latestBlock);
    const seen = new Set<number>();
    const ordered: number[] = [];
    for (const e of events) {
      const n = Number(e.args.claimNumber);
      if (!seen.has(n)) {
        seen.add(n);
        ordered.push(n);
      }
    }
    ordered.reverse();
    this.claimNumbersCache = ordered;
    this.claimIndexLastBlock = latestBlock;
    this.claimNumbersCacheAtMs = Date.now();

    let max = this.lastClaimNumberCache ?? 0n;
    for (const n of ordered) {
      const bn = BigInt(n);
      if (bn > max) max = bn;
    }
    if (ordered.length) this.lastClaimNumberCache = max;

    console.log(
      `[eclaim] ClaimUpserted index rebuilt: ${ordered.length} unique claimNumber(s) (V3+V1) through block ${latestBlock}`,
    );
    this.saveClaimNumbersToDiskNow();

    return ordered;
  }

  /** Keep list cache in sync when this process anchors a new claim. */
  private rememberClaimNumber(claimNumber: number, persist = true) {
    const n = Number(claimNumber);
    if (!Number.isFinite(n) || n <= 0) return;
    const bn = BigInt(n);
    if (this.lastClaimNumberCache == null || bn > this.lastClaimNumberCache) {
      this.lastClaimNumberCache = bn;
    }
    if (!this.claimNumbersCache) {
      this.claimNumbersCache = [n];
      this.claimNumbersCacheAtMs = Date.now();
      if (persist) this.scheduleSaveClaimNumbersToDisk();
      return;
    }
    if (this.claimNumbersCache[0] === n) {
      this.claimNumbersCacheAtMs = Date.now();
      return;
    }
    this.claimNumbersCache = this.claimNumbersCache.filter((x) => x !== n);
    this.claimNumbersCache.unshift(n);
    this.claimNumbersCacheAtMs = Date.now();
    if (persist) this.scheduleSaveClaimNumbersToDisk();
  }

  /** List candidates using local meta only (no RPC). Unknown / fhir-looking kept for page fetch. */
  private isListCandidate(n: number, recordUse?: RecordUse): boolean {
    const meta = this.metaCache.get(n);
    if (this.isDemoMeta(meta)) return false;
    if (recordUse && (meta?.recordUse || '—') !== recordUse) return false;
    if (!meta) return true;
    if (meta.source === 'fhir') return true;
    if (meta.claimType === 'institutional' && !meta.patientName && !meta.shaCode) return true;
    return false;
  }

  /** Validate facility + citizen + scheme against hash registries before gas spend. */
  private async assertRegistriesAuthorize(parsed: ReturnType<typeof parseFhirBundle>) {
    const claimAt = Number(parsed.dateFrom) || Math.floor(Date.now() / 1000);
    const now = Math.floor(Date.now() / 1000);
    // DB seed rows often pre-date on-chain registry licenses; optional import-time check.
    const atTime =
      process.env.REGISTRY_VALIDATE_AT_CLAIM_DATE === 'false' ? now : claimAt;
    const strict = process.env.REGISTRY_VALIDATION_ENABLED !== 'false';

    if (strict) {
      const providerOk = await this.providerRegistry.isProviderAuthorized(
        parsed.fid,
        atTime,
      );
      if (!providerOk) {
        throw new BadRequestException(
          `Facility "${parsed.fid}" is not registered or not authorized in ProviderRegistry. ` +
            `POST /api/public/integration/ensure-registries or register at /provider-registry.`,
        );
      }
    }

    if (this.verifiableRegistries.isConfigured('citizen')) {
      const ok = await this.verifiableRegistries.isAuthorized(
        'citizen',
        parsed.crId,
        atTime,
      );
      if (!ok) {
        throw new BadRequestException(
          `Citizen CR "${parsed.crId}" is not registered or not authorized. ` +
            `POST /api/public/integration/ensure-registries or register at /citizen-registry.`,
        );
      }
    }

    if (this.verifiableRegistries.isConfigured('insurer') && parsed.schemeCode) {
      const ok = await this.verifiableRegistries.isAuthorized(
        'insurer',
        parsed.schemeCode,
        atTime,
      );
      if (!ok) {
        throw new BadRequestException(
          `Scheme "${parsed.schemeCode}" is not registered or not authorized. ` +
            `POST /api/public/integration/ensure-registries or register at /insurer-registry.`,
        );
      }
    }
  }

  /** Pull registry rows from CLAIM_DB when missing on-chain (REGISTRY_AUTO_ENSURE !== false). */
  private async autoEnsureRegistries(
    parsed: ReturnType<typeof parseFhirBundle>,
    raw?: unknown,
  ) {
    if (process.env.REGISTRY_AUTO_ENSURE === 'false') return;
    const result = await this.registryEnsure.ensureFromParsed(parsed, raw);
    if (!result.ok) {
      const parts = [
        result.provider.error && `provider: ${result.provider.error}`,
        result.citizen.error && `citizen: ${result.citizen.error}`,
        result.scheme.error && `scheme: ${result.scheme.error}`,
      ].filter(Boolean);
      throw new BadRequestException(
        `Registry ensure failed — POST /api/public/integration/ensure-registries. ${parts.join('; ')}`,
      );
    }
  }

  /** Parse + validate FHIR; return claim struct for client-side MetaMask signing (no server tx). */
  async prepareFhirSubmit(raw: unknown) {
    const parsed = parseFhirBundle(raw);
    const isDuplicate = await this.checkDuplicate(parsed.claimId, parsed.recordUse);
    if (isDuplicate) {
      throw new BadRequestException(`Record already anchored for id "${parsed.claimId}"`);
    }
    await this.autoEnsureRegistries(parsed, raw);
    await this.assertRegistriesAuthorize(parsed);
    const claimNumber = await this.nextClaimNumber();
    const claimStruct = buildClaimStruct(parsed, claimNumber);
    return {
      claimStruct: {
        claimIdHash: claimStruct.claimIdHash,
        claimNumber: claimStruct.claimNumber.toString(),
        claimTypeHash: claimStruct.claimTypeHash,
        providerNameHash: claimStruct.providerNameHash,
        providerLevelHash: claimStruct.providerLevelHash,
        patientNameHash: claimStruct.patientNameHash,
        accessCodeHash: claimStruct.accessCodeHash,
        bundleIdHash: claimStruct.bundleIdHash,
        crIdHash: claimStruct.crIdHash,
        externalIdHash: claimStruct.externalIdHash,
        shaCodeHash: claimStruct.shaCodeHash,
        shaPackageCodeHash: claimStruct.shaPackageCodeHash,
        claimCodeHash: claimStruct.claimCodeHash,
        creationDate: claimStruct.creationDate.toString(),
        dateFrom: claimStruct.dateFrom.toString(),
        dateTo: claimStruct.dateTo.toString(),
        dateProcessed: claimStruct.dateProcessed.toString(),
        claimedTotal: claimStruct.claimedTotal.toString(),
        approvedTotal: claimStruct.approvedTotal.toString(),
        adjustment: claimStruct.adjustment.toString(),
        hasApprovedTotal: claimStruct.hasApprovedTotal,
        hasAdjustment: claimStruct.hasAdjustment,
        hasDateProcessed: claimStruct.hasDateProcessed,
        auditFlag: claimStruct.auditFlag,
        ipsClaim: claimStruct.ipsClaim,
        nationalIdHash: claimStruct.nationalIdHash,
        guaranteeIdHash: claimStruct.guaranteeIdHash,
        explanationHash: claimStruct.explanationHash,
        rejectionReasonHash: claimStruct.rejectionReasonHash,
        status: claimStruct.status,
        surveillanceStatus: claimStruct.surveillanceStatus,
        colourCodeHash: claimStruct.colourCodeHash,
        count: claimStruct.count.toString(),
      },
      claimId: parsed.claimId,
      recordUse: parsed.recordUse,
      fid: parsed.fid,
      bundleHash: parsed.bundleContentHash,
      claimedTotal: parsed.claimedTotal.toString(),
      meta: this.fhirMetaFromParsed(parsed),
    };
  }

  private async withSubmitLock<T>(fn: () => Promise<T>): Promise<T> {
    // Shared with citizen/provider register so one wallet never double-spends a nonce.
    return withChainWriteLock(fn);
  }

  /** Parse FHIR Bundle, anchor on ClaimRegistry (hashes only — no PII on-chain). */
  async submitFhirBundle(raw: unknown, opts?: { wait?: boolean; sponsorshipKey?: string }) {
    const wait = opts?.wait !== false;
    const sponsored = patronEnabled();
    if (opts?.sponsorshipKey !== undefined && !sponsored) {
      throw new BadRequestException('Patron sponsorship is disabled');
    }
    if (sponsored) assertPatronSubmitKey(opts?.sponsorshipKey);
    const patron = sponsored ? patronClaimConfig(ACTIVE_CHAIN.chainId) : null;
    if (patron && !wait) {
      throw new BadRequestException('Sponsored submission requires waiting for inclusion');
    }
    const parsed = parseFhirBundle(raw);
    const isDuplicate = !patron && await this.checkDuplicate(parsed.claimId, parsed.recordUse);
    if (isDuplicate) {
      throw new BadRequestException(`Record already anchored for id "${parsed.claimId}"`);
    }

    if (!patron) await this.autoEnsureRegistries(parsed, raw);

    await this.assertRegistriesAuthorize(parsed);

    return this.withSubmitLock(async () => {
      if (patron) {
        await this.assertSignerIsAuthorized(patron.signer, 'PATRON_SIGNER_PRIVATE_KEY');
        await this.assertPatronClaimIsNew(patron.signer, parsed.claimId);
      }
      const claimNumber = patron
        ? await this.nextPatronClaimNumber(patron.signer)
        : await this.nextClaimNumber();
      const claimStruct = buildClaimStruct(parsed, claimNumber);

      if (patron) {
        const result = await submitPatronClaim({
          chainId: ACTIVE_CHAIN.chainId,
          contractAddress: CONTRACT_ADDRESS,
          data: this.contract.interface.encodeFunctionData('upsertClaim', [claimStruct]),
          claimIdHash: claimStruct.claimIdHash,
          config: patron,
          provider: this.provider,
        });
        const receipt = await this.provider.getTransactionReceipt(result.txHash);
        const event = this.contract.interface.getEvent('ClaimUpserted');
        const anchored = event && receipt?.status === 1 && receipt.logs.some((log) =>
          log.address.toLowerCase() === CONTRACT_ADDRESS.toLowerCase() &&
          log.topics[0] === event.topicHash &&
          log.topics[1] === ethers.toBeHex(claimNumber, 32) &&
          log.topics[2] === claimStruct.claimIdHash,
        );
        if (!anchored) {
          throw new InternalServerErrorException(
            `Could not verify the claim event in sponsored transaction ${result.txHash}`,
          );
        }
        this.cacheClaimMeta(Number(claimNumber), this.fhirMetaFromParsed(parsed));
        this.rememberClaimNumber(Number(claimNumber));
        return {
          ...result,
          claimNumber: claimNumber.toString(),
          claimId: parsed.claimId,
          recordUse: parsed.recordUse,
          fid: parsed.fid,
          bundleHash: parsed.bundleContentHash,
          claimedTotal: parsed.claimedTotal.toString(),
          pending: false,
        };
      }

      const signer = this.getSigner();
      await this.assertSignerIsAuthorized(signer);
      const contractWithSigner = this.contract.connect(signer) as ethers.Contract;
      await this.assertSufficientGas(signer, contractWithSigner, claimStruct);
      const tx = await contractWithSigner.upsertClaim(claimStruct);

      const meta = this.fhirMetaFromParsed(parsed);
      this.cacheClaimMeta(Number(claimNumber), meta);
      this.rememberClaimNumber(Number(claimNumber));

      const base = {
        txHash: tx.hash,
        claimNumber: claimNumber.toString(),
        claimId: parsed.claimId,
        recordUse: parsed.recordUse,
        fid: parsed.fid,
        bundleHash: parsed.bundleContentHash,
        claimedTotal: parsed.claimedTotal.toString(),
        pending: !wait,
      };

      if (!wait) {
        // Return after broadcast, but keep chain-write lock until mined.
        // Apeiro RPC often lacks pending nonces; releasing early causes
        // "nonce is not consistent" / "insufficient gas price to replace".
        const mined = tx
          .wait()
          .then(async (receipt) => {
            if (!receipt) return;
            await logChainTransaction({
              label: 'submitFhirBundle / upsertClaim',
              contractName: 'ClaimRegistry',
              contractAddress: CONTRACT_ADDRESS,
              tx,
              receipt,
              provider: this.provider,
              extra: {
                claimNumber: claimNumber.toString(),
                claimId: parsed.claimId,
                recordUse: parsed.recordUse,
                fid: parsed.fid,
                claimedTotal: parsed.claimedTotal.toString(),
              },
            });
          })
          .catch((err) => {
            console.error('[submitFhirBundle] async receipt failed', err?.message || err);
          });
        extendChainWriteLock(mined);
        return base;
      }

      const receipt = await tx.wait();
      await logChainTransaction({
        label: 'submitFhirBundle / upsertClaim',
        contractName: 'ClaimRegistry',
        contractAddress: CONTRACT_ADDRESS,
        tx,
        receipt,
        provider: this.provider,
        extra: {
          claimNumber: claimNumber.toString(),
          claimId: parsed.claimId,
          recordUse: parsed.recordUse,
          fid: parsed.fid,
          claimedTotal: parsed.claimedTotal.toString(),
        },
      });

      return { ...base, txHash: receipt.hash, pending: false };
    });
  }

  /**
   * Anchor many FHIR bundles in a single ClaimRegistry.upsertClaims transaction.
   * Used by generate-claims-batch.mjs so Nest logs show batch activity.
   */
  async submitFhirBundleBatch(bundles: unknown[]) {
    if (!Array.isArray(bundles) || bundles.length === 0) {
      throw new BadRequestException('Body must include non-empty bundles: Bundle[]');
    }
    if (bundles.length > 50) {
      throw new BadRequestException('Max 50 bundles per batch');
    }

    const parsedList = bundles.map((raw, i) => {
      try {
        return parseFhirBundle(raw);
      } catch (e: any) {
        throw new BadRequestException(`Bundle[${i}]: ${e?.message || e}`);
      }
    });

    for (let i = 0; i < parsedList.length; i++) {
      const parsed = parsedList[i];
      const isDuplicate = await this.checkDuplicate(parsed.claimId, parsed.recordUse);
      if (isDuplicate) {
        throw new BadRequestException(
          `Record already anchored for id "${parsed.claimId}"`,
        );
      }
      await this.autoEnsureRegistries(parsed, bundles[i]);
      await this.assertRegistriesAuthorize(parsed);
    }

    return this.withSubmitLock(async () => {
      const claimNumbers: bigint[] = [];
      const structs = [];
      for (const parsed of parsedList) {
        const claimNumber = await this.nextClaimNumber();
        claimNumbers.push(claimNumber);
        structs.push(buildClaimStruct(parsed, claimNumber));
      }

      const signer = this.getSigner();
      await this.assertSignerIsAuthorized(signer);
      const contractWithSigner = this.contract.connect(signer) as ethers.Contract;

      let gasLimit: bigint;
      try {
        gasLimit = await contractWithSigner.upsertClaims.estimateGas(structs);
      } catch (e: any) {
        throw new BadRequestException(
          `upsertClaims estimateGas failed: ${e?.shortMessage || e?.message || e}`,
        );
      }
      const feeData = await this.provider.getFeeData();
      const gasPrice = feeData.gasPrice ?? 1_000_000_000n;
      const balance = await this.provider.getBalance(await signer.getAddress());
      const required = gasPrice * ((gasLimit * 130n) / 100n);
      if (balance < required) {
        throw new BadRequestException(
          `Insufficient balance for batch gas (need ~${ethers.formatEther(required)} ADI)`,
        );
      }

      console.log(
        `[submitFhirBundleBatch] sending ${structs.length} claims in ONE upsertClaims tx…`,
      );
      const tx = await contractWithSigner.upsertClaims(structs, {
        gasLimit: (gasLimit * 130n) / 100n,
      });
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) {
        throw new BadRequestException('upsertClaims transaction failed');
      }

      const items = parsedList.map((parsed, i) => {
        const claimNumber = claimNumbers[i];
        const meta = this.fhirMetaFromParsed(parsed);
        this.cacheClaimMeta(Number(claimNumber), meta);
        return {
          claimNumber: claimNumber.toString(),
          claimId: parsed.claimId,
          recordUse: parsed.recordUse,
          fid: parsed.fid,
          claimedTotal: parsed.claimedTotal.toString(),
        };
      });

      await logChainTransaction({
        label: `submitFhirBundleBatch / upsertClaims (n=${structs.length})`,
        contractName: 'ClaimRegistry',
        contractAddress: CONTRACT_ADDRESS,
        tx,
        receipt,
        provider: this.provider,
        extra: {
          batchSize: structs.length,
          claimNumbers: items.map((x) => x.claimNumber),
          claimIds: items.map((x) => x.claimId),
        },
      });

      console.log(
        `[submitFhirBundleBatch] OK block=${receipt.blockNumber} tx=${tx.hash} n=${structs.length}`,
      );

      return {
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        batchSize: structs.length,
        pending: false,
        items,
      };
    });
  }

  async getClaim(claimNumber: number) {
    const meta = this.metaCache.get(claimNumber);

    // Try primary (new) contract first
    try {
      const claim = await this.ownerStaticCall('getClaim', claimNumber);
      if (this.isFhirClaim(claimNumber, meta, claim)) {
        return this.mapClaimStruct(claim, meta);
      }
    } catch { /* not found in primary — try legacy */ }

    // Try legacy contract
    if (this.legacyContract) {
      try {
        const from = await this.legacyOwnerAddressForReads();
        const raw = await this.legacyContract['getClaim'].staticCall(claimNumber, { from });
        const claim = this.normalizeV1Claim(raw);
        if (this.isFhirClaim(claimNumber, meta, claim)) {
          return this.mapClaimStruct(claim, meta);
        }
      } catch { /* not found in legacy either */ }
    }

    throw new NotFoundException(`Claim ${claimNumber} not found`);
  }

  private async findIdHashInContract(contract: ethers.Contract, claimIdHash: string): Promise<number | null> {
    const latestBlock = await this.provider.getBlockNumber();
    const filter = contract.filters.ClaimUpserted(null, claimIdHash);
    const events = await this.queryFilterInChunks(contract, filter, 0, latestBlock);
    if (!events.length) return null;
    return Number((events[events.length - 1] as any).args.claimNumber);
  }

  /**
   * eth_getLogs with small chunks + split-retry. Large ranges often return empty/fail on Apeiro.
   */
  private async queryFilterInChunks(
    contract: ethers.Contract,
    filter: any,
    startBlock: number,
    latestBlock: number,
  ): Promise<any[]> {
    const chunkSize = EclaimContractService.LOG_CHUNK_BLOCKS;
    const concurrency = EclaimContractService.LOG_CHUNK_CONCURRENCY;
    const ranges: Array<[number, number]> = [];
    for (let from = startBlock; from <= latestBlock; from += chunkSize) {
      ranges.push([from, Math.min(from + chunkSize - 1, latestBlock)]);
    }

    const queryRange = async (from: number, to: number): Promise<any[]> => {
      try {
        return await contract.queryFilter(filter, from, to);
      } catch {
        if (to <= from) return [];
        if (to - from <= 0) return [];
        const mid = Math.floor((from + to) / 2);
        if (mid < from || mid >= to) return [];
        const [left, right] = await Promise.all([
          queryRange(from, mid),
          queryRange(mid + 1, to),
        ]);
        return [...left, ...right];
      }
    };

    const events: any[] = [];
    for (let i = 0; i < ranges.length; i += concurrency) {
      const batch = ranges.slice(i, i + concurrency);
      const parts = await Promise.all(batch.map(([from, to]) => queryRange(from, to)));
      for (const part of parts) events.push(...part);
    }
    return events;
  }

  /** Find claimNumber by querying ClaimUpserted events filtered on claimIdHash (both contracts) */
  private async findClaimNumberByIdHash(claimIdHash: string): Promise<number | null> {
    const result = await this.findIdHashInContract(this.contract, claimIdHash);
    if (result !== null) return result;
    if (this.legacyContract) {
      return this.findIdHashInContract(this.legacyContract, claimIdHash);
    }
    return null;
  }

  async getClaimByClaimId(claimId: string) {
    const id = claimId?.trim();
    if (!id) {
      throw new BadRequestException('claimId is required');
    }
    // Browse copies the on-chain hash when the original ID is unavailable.
    let claimNumber = /^0x[0-9a-f]{64}$/i.test(id)
      ? await this.findClaimNumberByIdHash(id.toLowerCase())
      : null;
    if (claimNumber === null) {
      claimNumber = await this.findClaimNumberByIdHash(h(id));
    }

    if (claimNumber === null) {
      throw new NotFoundException(`No claim found for claimId "${claimId}"`);
    }
    return this.getClaim(claimNumber);
  }

  async checkDuplicate(claimId: string, _fileType: string) {
    if (!claimId) return false;
    const claimIdHash = h(claimId);
    const claimNumber = await this.findClaimNumberByIdHash(claimIdHash);
    return claimNumber !== null;
  }

  private async queryEventsFrom(
    contract: ethers.Contract,
    startBlock = 0,
    endBlock?: number,
  ) {
    const latestBlock =
      endBlock ?? (await this.provider.getBlockNumber());
    const from = Math.max(0, startBlock);
    if (from > latestBlock) return [];
    return this.queryFilterInChunks(
      contract,
      contract.filters.ClaimUpserted(),
      from,
      latestBlock,
    );
  }

  /** Query ClaimUpserted events from both contracts over [fromBlock, toBlock]. */
  private async queryClaimUpsertedEventsRange(
    fromBlock: number,
    toBlock: number,
  ) {
    const allEvents = await this.queryEventsFrom(
      this.contract,
      fromBlock,
      toBlock,
    );
    if (this.legacyContract) {
      const legacyEvents = await this.queryEventsFrom(
        this.legacyContract,
        fromBlock,
        toBlock,
      );
      allEvents.push(...legacyEvents);
    }
    return allEvents;
  }

  async getAllClaims(page = 0, size = 50, recordUse?: RecordUse) {
    try {
      const pageNo = Math.max(0, Number(page) || 0);
      const pageSize = Math.min(200, Math.max(1, Number(size) || 50));

      const ordered = await this.getOrderedClaimNumbers();
      const candidates = ordered.filter((n) => this.isListCandidate(n, recordUse));
      const totalElements = candidates.length;
      const totalPages = Math.ceil(totalElements / pageSize) || 1;

      const from = await this.ownerAddressForReads();
      const tryGetClaim = async (n: number) => {
        try {
          return await this.contract['getClaim'].staticCall(n, { from });
        } catch {
          if (this.legacyContract) {
            try {
              const legacyFrom = await this.legacyOwnerAddressForReads();
              const raw = await this.legacyContract['getClaim'].staticCall(n, {
                from: legacyFrom,
              });
              return this.normalizeV1Claim(raw);
            } catch {
              /* not found */
            }
          }
          return null;
        }
      };

      // Only RPC getClaim for this page; walk forward if some rows filter out.
      const claims: ReturnType<EclaimContractService['mapClaimStruct']>[] = [];
      let i = pageNo * pageSize;
      while (claims.length < pageSize && i < candidates.length) {
        const need = pageSize - claims.length;
        const batch = candidates.slice(i, i + need);
        i += batch.length;

        const loaded = await Promise.all(
          batch.map(async (n) => {
            const meta = this.metaCache.get(n);
            try {
              const claim = await tryGetClaim(n);
              if (!claim) return null;
              if (!this.isFhirClaim(n, meta, claim)) return null;
              if (recordUse && (meta?.recordUse || '—') !== recordUse) return null;
              return this.mapClaimStruct(claim, meta);
            } catch {
              return null;
            }
          }),
        );
        for (const row of loaded) {
          if (row) claims.push(row);
        }
      }

      return {
        claims,
        page: {
          totalPages,
          totalElements,
          size: pageSize,
          number: pageNo,
        },
      };
    } catch (error: any) {
      throw new InternalServerErrorException(error?.message || 'Failed to fetch claims');
    }
  }

  async setClaimStatus(claimNumber: number, status: number) {
    const signer = this.getSigner();
    await this.assertSignerIsAuthorized(signer);
    const contractWithSigner = this.contract.connect(signer) as ethers.Contract;
    const tx = await contractWithSigner.setClaimStatus(claimNumber, status);
    const receipt = await tx.wait();
    await logChainTransaction({
      label: 'setClaimStatus',
      contractName: 'ClaimRegistry',
      contractAddress: CONTRACT_ADDRESS,
      tx,
      receipt,
      provider: this.provider,
      extra: { claimNumber, status },
    });
    return { txHash: txHashFromReceipt(receipt), claimNumber };
  }
}
